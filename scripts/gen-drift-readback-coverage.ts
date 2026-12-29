import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { parseProviderSource } from './gen-property-coverage.ts';
import {
  ModuleIndex,
  branchReach,
  classMembers,
  endsClause,
  isResourceTypeOperand,
  type SourceHost,
} from './gen-update-path-coverage.ts';
import { escapeCell } from './markdown-table.ts';
export { ModuleIndex, type SourceHost };
import { companionFiles } from './provider-companion-files.ts';
import { ReadMembers, memberProblems, memberRow, type MemberRow } from './drift-readback-members.ts';
import { LEFT_OUT, UNDECIDED } from './drift-readback-members-baseline.ts';
import { READ_ONLY_PATHS_SNAPSHOT } from '../src/provisioning/read-only-snapshot.generated.ts';
import { SDK_UNMODELLED_NESTED_PATHS } from '../src/provisioning/sdk-unmodelled-nested-paths.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/drift-readback-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/drift-readback-coverage.md');

export interface BaselineEntry {
  readonly issue?: number;
  readonly reason: string;
}

export const baselineKey = (resourceType: string, prop: string): string =>
  `${resourceType}#${prop}`;

export const DRIFT_READBACK_BASELINE: ReadonlyMap<string, BaselineEntry> = new Map<
  string,
  BaselineEntry
>([
  ...(
    [
      ['AWS::AutoScaling::AutoScalingGroup', 'SkipZonalShiftValidation'],
      ['AWS::Connect::Instance', 'DirectoryId'],
      ['AWS::EFS::FileSystem', 'BypassPolicyLockoutSafetyCheck'],
      ['AWS::Events::EventBus', 'EventSourceName'],
      ['AWS::Glue::Trigger', 'StartOnCreation'],
      ['AWS::Route53::RecordSet', 'Comment'],
      ['AWS::Route53::RecordSet', 'HostedZoneName'],
      ['AWS::StepFunctions::StateMachine', 'DefinitionS3Location'],
      ['AWS::StepFunctions::StateMachine', 'DefinitionSubstitutions'],
    ] as const
  ).map(([t, p]): [string, BaselineEntry] => [
    baselineKey(t, p),
    { reason: 'write-only in the CloudFormation registry schema: AWS never returns it' },
  ]),
  [
    'AWS::AutoScaling::AutoScalingGroup#DefaultCooldown',
    {
      reason:
        'a spelling of Cooldown outside the schema capture; the readback returns the live value as Cooldown',
    },
  ],
  [
    'AWS::BedrockAgentCore::Runtime#ClientToken',
    { reason: 'an idempotency token outside the schema capture: no read returns it' },
  ],
  [
    'AWS::Route53::RecordSetGroup#Comment',
    { reason: 'the change-batch comment, kept by no record set: nothing returns it' },
  ],
  [
    'AWS::StepFunctions::StateMachine#DefinitionString',
    { reason: 'read back parsed, as Definition, which the captured baseline compares' },
  ],
  ...(['Count', 'Handle', 'Timeout'] as const).map((p): [string, BaselineEntry] => [
    `AWS::CloudFormation::WaitCondition#${p}`,
    { reason: 'cdkd-side input to the S3 signal poll: no AWS resource holds it' },
  ]),
  ...(
    [
      ['AWS::Lambda::Url', 'Qualifier'],
      ['AWS::S3Express::DirectoryBucket', 'LocationName'],
    ] as const
  ).map(([t, p]): [string, BaselineEntry] => [
    baselineKey(t, p),
    { reason: 'create-only and part of the physical id: it cannot change out of band' },
  ]),
]);

function isDeclarationName(n: ts.Identifier): boolean {
  const p = n.parent;
  if (!p) return false;
  if (
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isBindingElement(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isClassDeclaration(p)) &&
    (p as { name?: ts.Node }).name === n
  ) {
    return true;
  }
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if (ts.isBindingElement(p) && p.propertyName === n) return true;
  return false;
}

function inCommandRequest(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isNewExpression(cur) && ts.isIdentifier(cur.expression) && /Command$/.test(cur.expression.text)) {
      return true;
    }
    if (ts.isFunctionLike(cur) || ts.isBlock(cur)) return false;
  }
  return false;
}

function isAssignmentTarget(n: ts.Node): boolean {
  const p = n.parent;
  return (
    p !== undefined &&
    ts.isBinaryExpression(p) &&
    p.left === n &&
    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

function nameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return null;
}

export interface WalkInput {
  readonly cls: ts.ClassDeclaration;
  readonly file: string;
  readonly companions: ReadonlyMap<string, { file: string; fn: ts.FunctionDeclaration }>;
  readonly index: ModuleIndex;
  readonly ownFiles?: { has(f: string): boolean };
}

const REPORTING_CALLEE = /warn|log|debug|record|settle|unsettled/i;

function calleeName(call: ts.CallExpression): string | null {
  const c = call.expression;
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  return null;
}

export interface ReadbackWalk {
  readonly hasReadback: boolean;
  readonly names: ReadonlySet<string>;
  readonly unknown: ReadonlySet<string>;
  readonly unresolved: ReadonlySet<string>;
}

export function walkReadback(input: WalkInput, resourceType: string): ReadbackWalk {
  const { cls, file, companions, index } = input;
  const members = classMembers(cls, file, index);
  const fallbackOwn = new Set([file, ...[...companions.values()].map((c) => c.file)]);
  const ownFiles = input.ownFiles ?? fallbackOwn;
  // A mixin provider installs companion-file `this:` functions on its prototype, so those count as
  // methods.
  const memberOrCompanion = (name: string): { node: ts.Node; file: string } | undefined => {
    const member = members.get(name);
    if (member) return member;
    const comp = companions.get(name);
    return comp?.fn.body ? { node: comp.fn.body, file: comp.file } : undefined;
  };
  const entry = memberOrCompanion('readCurrentState');
  const unresolved = new Set<string>();
  const names = new Set<string>();
  const unknown = new Set<string>();
  if (!entry) return { hasReadback: false, names, unknown, unresolved };
  const isOwn = (f: string): boolean => f === entry.file || ownFiles.has(f);

  const resolveTarget = (n: ts.Node, nodeFile: string): { node: ts.Node; file: string } | null => {
    if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const member = members.get(n.name.text);
      if (member) return member;
      const comp = companions.get(n.name.text);
      return comp?.fn.body ? { node: comp.fn.body, file: comp.file } : null;
    }
    if (ts.isIdentifier(n) && !isDeclarationName(n)) {
      const hit = index.resolve(nodeFile, n.text);
      // Don't follow classes (infrastructure) or generated modules (they name every type's
      // properties).
      if (hit && !ts.isClassDeclaration(hit.node) && !hit.file.endsWith('.generated.ts')) {
        return ts.isFunctionDeclaration(hit.node)
          ? hit.node.body
            ? { node: hit.node.body, file: hit.file }
            : null
          : ts.isVariableDeclaration(hit.node)
            ? hit.node.initializer
              ? { node: hit.node.initializer, file: hit.file }
              : null
            : hit;
      }
    }
    return null;
  };

  const walk = (root: ts.Node, rootFile: string, take: (name: string) => void): void => {
    const seen = new Set<ts.Node>();
    const queue: Array<{ node: ts.Node; file: string }> = [{ node: root, file: rootFile }];
    const visit = (n: ts.Node, f: string): void => {
      const onName = (name: string): void => {
        if (isOwn(f)) take(name);
      };
      if (ts.isTypeNode(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) return;
      if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
        const condition = ts.isIfStatement(n) ? n.expression : n.condition;
        const reach = branchReach(condition, resourceType);
        if (reach) {
          visit(condition, f);
          const [whenTrue, whenFalse] = ts.isIfStatement(n)
            ? [n.thenStatement, n.elseStatement]
            : [n.whenTrue, n.whenFalse];
          if (reach.then) visit(whenTrue, f);
          if (reach.else && whenFalse) visit(whenFalse, f);
          return;
        }
      }
      if (ts.isBlock(n) || ts.isSourceFile(n)) {
        for (const st of n.statements) {
          visit(st, f);
          if (!ts.isIfStatement(st)) continue;
          const reach = branchReach(st.expression, resourceType);
          if (!reach) continue;
          if (reach.then && !reach.else && endsClause([st.thenStatement])) break;
          if (reach.else && !reach.then && st.elseStatement && endsClause([st.elseStatement])) break;
        }
        return;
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
          for (let i = start; start >= 0 && i < clauses.length; i++) {
            for (const st of clauses[i]!.statements) visit(st, f);
            if (endsClause(clauses[i]!.statements)) break;
          }
          return;
        }
      }
      if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
        const t = nameText(n.name);
        if (t !== null && !inCommandRequest(n)) onName(t);
      } else if (ts.isPropertyAccessExpression(n) && isAssignmentTarget(n)) {
        onName(n.name.text);
      } else if (ts.isStringLiteralLike(n) && !inCommandRequest(n)) {
        const p = n.parent;
        const isElementRead =
          ts.isElementAccessExpression(p) && p.argumentExpression === n && !isAssignmentTarget(p);
        const isImport = ts.isImportDeclaration(p) || ts.isExportDeclaration(p);
        const isKey = ts.isPropertyAssignment(p) && p.name === n;
        const isReported =
          ts.isCallExpression(p) &&
          p.arguments.includes(n as ts.Expression) &&
          REPORTING_CALLEE.test(calleeName(p) ?? '');
        const isCompared =
          ts.isBinaryExpression(p) &&
          [
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken,
            ts.SyntaxKind.EqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsToken,
          ].includes(p.operatorToken.kind);
        if (!isElementRead && !isImport && !isKey && !isReported && !isCompared) onName(n.text);
      }
      const target = resolveTarget(n, f);
      if (target) {
        if (!seen.has(target.node)) {
          seen.add(target.node);
          queue.push(target);
        }
      } else if (
        ts.isPropertyAccessExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ThisKeyword &&
        ts.isCallExpression(n.parent) &&
        n.parent.expression === n
      ) {
        unresolved.add(n.name.text);
      }
      ts.forEachChild(n, (c) => visit(c, f));
    };
    seen.add(root);
    while (queue.length > 0) {
      const next = queue.shift()!;
      visit(next.node, next.file);
    }
  };

  walk(entry.node, entry.file, (name) => names.add(name));
  const unknownMember = memberOrCompanion('getDriftUnknownPaths');
  if (unknownMember) {
    walk(unknownMember.node, unknownMember.file, (name) => {
      if (/^[A-Z][A-Za-z0-9]*$/.test(name)) unknown.add(name);
    });
  }
  return { hasReadback: true, names, unknown, unresolved };
}

export type Status = 'read' | 'unknown' | 'baseline' | 'gap';

export interface PropertyRow {
  readonly property: string;
  readonly status: Status;
  readonly issue?: number;
  readonly reason?: string;
  readonly outsideSchema?: true;
}

export interface TypeRow {
  readonly resourceType: string;
  readonly file: string;
  readonly className: string;
  readonly hasReadback: boolean;
  readonly properties: readonly PropertyRow[];
  readonly unresolved: readonly string[];
}

export interface SchemaFacts {
  readonly properties: ReadonlySet<string>;
  readonly readOnly: ReadonlySet<string>;
}

export interface ClassifyInput {
  readonly file: string;
  readonly companions: readonly string[];
  readonly index: ModuleIndex;
  readonly schema: (resourceType: string) => SchemaFacts | null;
  readonly baseline?: ReadonlyMap<string, BaselineEntry>;
  readonly displayFile?: string;
  readonly helperFamilies?: ReadonlyMap<string, string | null>;
}

export function providerFamily(providerFile: string): string {
  return basename(providerFile).replace(/-provider\.ts$/, '').split('-')[0]!;
}

export function helperFamilies(
  providerFiles: readonly string[],
  companionsOf: (providerFile: string) => readonly string[],
  index: ModuleIndex
): Map<string, string | null> {
  const families = new Map<string, Set<string>>();
  for (const pf of providerFiles) {
    const root = dirname(pf);
    for (const f of [pf, ...companionsOf(pf)]) {
      for (const imp of index.get(f)?.imports.values() ?? []) {
        if (dirname(imp.file) !== root || imp.file.endsWith('-provider.ts')) continue;
        const set = families.get(imp.file) ?? new Set<string>();
        set.add(providerFamily(pf));
        families.set(imp.file, set);
      }
    }
  }
  return new Map([...families].map(([h, set]) => [h, set.size === 1 ? [...set][0]! : null]));
}

function providerOwnFiles(
  file: string,
  companions: readonly string[],
  families: ReadonlyMap<string, string | null>
): { has(f: string): boolean } {
  const own = new Set([file, ...companions]);
  const family = providerFamily(file);
  return { has: (f) => own.has(f) || families.get(f) === family };
}

export function classifyFile(input: ClassifyInput): TypeRow[] {
  const { file, index, schema } = input;
  const baseline = input.baseline ?? DRIFT_READBACK_BASELINE;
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
  const ownFiles = providerOwnFiles(file, input.companions, input.helperFamilies ?? new Map());
  const visit = (n: ts.Node): void => {
    if (ts.isClassDeclaration(n) && n.name) {
      const handled = parseProviderSource(n.getText(), file).handled;
      for (const [resourceType, props] of handled) {
        const facts = schema(resourceType);
        if (!facts) {
          throw new Error(`${resourceType} (${input.displayFile ?? file}) has no CFn schema fixture`);
        }
        const walk = walkReadback({ cls: n, file, companions, index, ownFiles }, resourceType);
        const sorted = [...props]
          .filter((p) => !facts.readOnly.has(p))
          .sort((a, b) => a.localeCompare(b));
        const classifyOne = (p: string): PropertyRow => {
          if (walk.names.has(p)) return { property: p, status: 'read' };
          if (walk.unknown.has(p)) return { property: p, status: 'unknown' };
          const b = baseline.get(baselineKey(resourceType, p));
          if (!b) return { property: p, status: 'gap' };
          return {
            property: p,
            status: 'baseline',
            ...(b.issue !== undefined ? { issue: b.issue } : {}),
            reason: b.reason,
          };
        };
        const properties: PropertyRow[] = walk.hasReadback
          ? sorted.map((p): PropertyRow => {
              const row = classifyOne(p);
              return facts.properties.has(p) ? row : { ...row, outsideSchema: true };
            })
          : [];
        rows.push({
          resourceType,
          file: input.displayFile ?? file,
          className: n.name.text,
          hasReadback: walk.hasReadback,
          properties,
          unresolved: [...walk.unresolved].sort((a, b) => a.localeCompare(b)),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return rows;
}

export interface DriftReadbackCoverageReport {
  readonly summary: {
    readonly types: number;
    readonly noReadback: number;
    readonly properties: number;
    readonly read: number;
    readonly unknown: number;
    readonly baseline: number;
    readonly gap: number;
    readonly outsideSchema: number;
  };
  readonly types: readonly TypeRow[];
}

export function buildReport(rows: readonly TypeRow[]): DriftReadbackCoverageReport {
  const sorted = [...rows].sort((a, b) => a.resourceType.localeCompare(b.resourceType));
  const all = sorted.flatMap((r) => r.properties);
  const count = (s: Status): number => all.filter((p) => p.status === s).length;
  return {
    summary: {
      types: sorted.length,
      noReadback: sorted.filter((r) => !r.hasReadback).length,
      properties: all.length,
      read: count('read'),
      unknown: count('unknown'),
      baseline: count('baseline'),
      gap: count('gap'),
      outsideSchema: all.filter((p) => p.outsideSchema).length,
    },
    types: sorted,
  };
}

export function findGaps(report: DriftReadbackCoverageReport): string[] {
  return report.types.flatMap((t) =>
    t.properties.filter((p) => p.status === 'gap').map((p) => baselineKey(t.resourceType, p.property))
  );
}

export function findUnresolved(report: DriftReadbackCoverageReport): string[] {
  return report.types.flatMap((t) =>
    t.unresolved.map((u) => `${t.className} (${t.resourceType}): this.${u}()`)
  );
}

export function findStaleBaselineEntries(
  report: DriftReadbackCoverageReport,
  baseline: ReadonlyMap<string, BaselineEntry> = DRIFT_READBACK_BASELINE
): string[] {
  const live = new Set(
    report.types.flatMap((t) =>
      t.properties
        .filter((p) => p.status === 'baseline')
        .map((p) => baselineKey(t.resourceType, p.property))
    )
  );
  return [...baseline.keys()].filter((k) => !live.has(k)).sort();
}

function loadSchema(resourceType: string): SchemaFacts | null {
  const path = join(FIXTURE_DIR, `${resourceType.replace(/::/g, '-')}.json`);
  if (!existsSync(path)) return null;
  const f = JSON.parse(readFileSync(path, 'utf8')) as {
    properties: string[];
    readOnlyProperties: string[];
  };
  return { properties: new Set(f.properties), readOnly: new Set(f.readOnlyProperties) };
}

const diskHost: SourceHost = {
  read: (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
};

export function loadReport(host: SourceHost = diskHost): DriftReadbackCoverageReport {
  const index = new ModuleIndex(host);
  const rows: TypeRow[] = [];
  const files = readdirSync(PROVIDERS_DIR)
    .sort()
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(PROVIDERS_DIR, name));
  const families = helperFamilies(
    files.filter((f) => f.endsWith('-provider.ts')),
    companionFiles,
    index
  );
  for (const file of files) {
    rows.push(
      ...classifyFile({
        file,
        companions: companionFiles(file),
        index,
        schema: loadSchema,
        displayFile: relative(repoRoot, file),
        helperFamilies: families,
      })
    );
  }
  return buildReport(rows);
}

/** What the readback builds, for every property it names and the members below it. */
export function loadMembers(report: DriftReadbackCoverageReport): MemberRow[] {
  const types = report.types.filter((t) => t.hasReadback);
  const config = ts.getParsedCommandLineOfConfigFile(join(repoRoot, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, ' '));
    },
  })!;
  const filesOf = (file: string): string[] => [join(repoRoot, file), ...companionFiles(join(repoRoot, file))];
  const scan = new ReadMembers(ts.createProgram([...new Set(types.flatMap((t) => filesOf(t.file)))], config.options));
  return types.map(({ resourceType: type, file, className, properties }) => {
    const { propertyTypes, nestedPropertyPaths, nestedProperties } = JSON.parse(
      readFileSync(join(FIXTURE_DIR, `${type.replace(/::/g, '-')}.json`), 'utf8')
    ) as Partial<Record<'propertyTypes' | 'nestedPropertyPaths' | 'nestedProperties', Record<string, string[]>>>;
    const read = new Set(properties.filter((p) => p.status === 'read').map((p) => p.property));
    // A path that ends in `[]` or `{}` is the item of a member that has its own path.
    const typed = Object.keys(propertyTypes ?? {}).filter((path) => !/[\]}]$/.test(path));
    const nested = Object.entries(nestedPropertyPaths ?? {}).flatMap(([top, below]) => below.map((path) => `${top}.${path}`));
    const names = new Set([...read, ...typed, ...nested].map((path) => path.replace(/\[\]|\{\}/g, '')));
    const paths = [...names].map((path) => path.split('.')).filter(([top]) => read.has(top!));
    for (const top of Object.keys(nestedProperties ?? {})) {
      const isEmpty = read.has(top) && !paths.some((path) => path[0] === top && path.length > 1);
      if (isEmpty) throw new Error(`${type}: the schema capture has members below ${top}, but no path to them`);
    }
    const notReadable = [
      ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path.filter((name) => name !== '*')),
      ...(SDK_UNMODELLED_NESTED_PATHS[type] ?? []).map((path) => path.split('.')),
    ];
    const [own, ...companions] = filesOf(file);
    return memberRow(scan, { file: own!, className, companionFiles: companions, type }, paths, notReadable);
  });
}

function renderMembers(rows: readonly MemberRow[]): string[] {
  const sum = (count: (row: MemberRow) => number): number => rows.reduce((n, row) => n + count(row), 0);
  const undecided = rows.flatMap((row) => Object.entries(row.undecided).map(([p, paths]) => [row.resourceType, p, paths] as const));
  return [
    ...['## Members below the top level', ''],
    'A scan of what each read builds, checked against `scripts/drift-readback-members-baseline.ts`. ' +
      'Undecided means that the scan cannot follow the code, not that the member is left out.',
    '',
    `- Read back: **${sum((row) => row.read)}**`,
    `- Read-only in the schema, or not in the SDK: **${sum((row) => row.notReadable)}**`,
    `- Undecided: **${undecided.reduce((n, [, , paths]) => n + paths.length, 0)}**`,
    '',
    ...['| Type | Left out | Reason |', '| --- | --- | --- |'],
    ...Object.entries(LEFT_OUT).flatMap(([type, groups]) =>
      groups.map(([reason, ...paths]) => `| \`${type}\` | ${paths.map((path) => `\`${path}\``).join(', ')} | ${escapeCell(reason)} |`)
    ),
    '',
    ...['| Type | Property | Undecided members |', '| --- | --- | --- |'],
    ...undecided.map(([type, property, paths]) => `| \`${type}\` | \`${property}\` | ${paths.join(', ')} |`),
    '',
  ];
}

function renderMarkdown(report: DriftReadbackCoverageReport, members: readonly MemberRow[]): string {
  const s = report.summary;
  const lines: string[] = [
    '---',
    'title: "Drift readback property coverage matrix"',
    'unlisted: true',
    '---',
    '',
    '# SDK-provider drift readback property coverage matrix',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-drift-readback-coverage.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:drift-readback-coverage`. -->',
    '',
    'For every SDK provider type and every top-level property its `handledProperties` ' +
      'declares that the CloudFormation schema does not mark read-only, whether the ' +
      "provider's `readCurrentState` can return it. The deploy-time drift baseline is " +
      'captured through the same readback, so a property it never returns is never ' +
      'compared, and `cdkd drift` reports no drift for it whatever AWS holds (issue #6696).',
    '',
    '## Summary',
    '',
    `- SDK provider types: **${s.types}** (without a readback, reported as \`drift unknown\`: **${s.noReadback}**)`,
    `- Handled properties classified: **${s.properties}**`,
    `- Named on the readback path: **${s.read}**`,
    `- Declared unreadable by \`getDriftUnknownPaths\`: **${s.unknown}**`,
    `- In the committed baseline (does NOT block CI): **${s.baseline}**`,
    `- Classified though the schema capture does not list them: **${s.outsideSchema}**`,
    `- **Gaps (blocks CI): ${s.gap}**`,
    '',
    '## Gaps and baseline entries',
    '',
  ];
  const flagged = report.types.flatMap((t) =>
    t.properties.filter((p) => p.status === 'gap' || p.status === 'baseline').map((p) => ({ t, p }))
  );
  if (flagged.length === 0) {
    lines.push('None. Every classified property is named on its readback path.', '');
  } else {
    lines.push('| Type | Property | Status | Issue | Reason |', '| --- | --- | --- | --- | --- |');
    for (const { t, p } of flagged) {
      lines.push(
        `| \`${t.resourceType}\` | \`${p.property}\` | ${p.status} | ${p.issue !== undefined ? `#${p.issue}` : ''} | ${escapeCell(p.reason ?? '')} |`
      );
    }
    lines.push('');
  }
  const noReadback = report.types.filter((t) => !t.hasReadback);
  lines.push('## Types without a readback', '');
  if (noReadback.length === 0) lines.push('None.', '');
  else {
    lines.push('| Type | Provider |', '| --- | --- |');
    for (const t of noReadback) lines.push(`| \`${t.resourceType}\` | \`${t.className}\` |`);
    lines.push('');
  }
  lines.push('## Full classification', '', '| Type | Provider | Read | Declared unreadable |', '| --- | --- | --- | --- |');
  for (const t of report.types.filter((r) => r.hasReadback)) {
    const names = (st: Status): string =>
      t.properties
        .filter((p) => p.status === st)
        .map((p) => p.property)
        .join(', ');
    lines.push(
      `| \`${t.resourceType}\` | \`${t.className}\` | ${escapeCell(names('read'))} | ${escapeCell(names('unknown'))} |`
    );
  }
  lines.push('', ...renderMembers(members));
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const report = loadReport();
  const members = loadMembers(report);
  if (process.argv.includes('--check')) {
    const gaps = findGaps(report);
    const stale = findStaleBaselineEntries(report);
    const unresolved = findUnresolved(report);
    const problems = memberProblems(members, { left: LEFT_OUT, undecided: UNDECIDED });
    if (gaps.length + stale.length + unresolved.length + problems.length > 0) {
      process.stderr.write(
        'drift-readback-coverage: FAIL\n' +
          (gaps.length > 0
            ? "A handled property the drift readback never returns is never compared: the\n" +
              'deploy-time baseline is captured through the same readback, so `cdkd drift`\n' +
              'reports no drift for it whatever AWS holds (#6696). Return it from\n' +
              'readCurrentState, declare it in getDriftUnknownPaths when AWS cannot return\n' +
              'it, OR add a DRIFT_READBACK_BASELINE entry (with its issue) in\n' +
              'scripts/gen-drift-readback-coverage.ts.\n' +
              gaps.map((g) => `  gap: ${g}\n`).join('')
            : '') +
          (stale.length > 0
            ? 'DRIFT_READBACK_BASELINE entries that are no longer gaps — delete them:\n' +
              stale.map((g) => `  stale: ${g}\n`).join('')
            : '') +
          (unresolved.length > 0
            ? 'readCurrentState() reaches this.x() calls that resolve to no member, base-class\n' +
              'member or companion function, so the code behind them is unseen:\n' +
              unresolved.map((u) => `  unresolved: ${u}\n`).join('')
            : '') +
          (problems.length > 0
            ? 'Below the top level (scripts/drift-readback-members-baseline.ts): read a member that AWS returns;\n' +
              'for one it does not return, add a row to LEFT_OUT with the reason. For an undecided one, read the\n' +
              'code by hand, then set the count in UNDECIDED. Then run `vp run gen:drift-readback-coverage`:\n' +
              problems.map((p) => `  ${p}\n`).join('')
            : '')
      );
      process.exit(1);
    }
    process.stderr.write(
      `drift-readback-coverage: OK — ${report.summary.properties} handled properties over ` +
        `${report.summary.types} types, 0 gaps (${report.summary.baseline} in the baseline).\n`
    );
    return;
  }
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report, members) + '\n');
  process.stderr.write(
    `drift-readback-coverage: wrote drift-readback-coverage.{json,md} — ${report.summary.properties} ` +
      `properties, ${report.summary.read} read, ${report.summary.unknown} declared unreadable, ` +
      `${report.summary.baseline} baseline, ${report.summary.gap} gap(s).\n`
  );
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`drift-readback-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
