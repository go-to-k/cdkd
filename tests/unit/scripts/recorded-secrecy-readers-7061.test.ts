import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseSync } from 'vite-plus';
import { describe, expect, it } from 'vite-plus/test';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { READS_RECORD_TEXT_DEEP } from './recorded-secrecy-deep-readers-7151.js';
import {
  countDynamicReferenceOpenings,
  dynamicReferenceBody,
  dynamicReferenceOpeners,
  isMaskLeaf,
  isMaskRun,
  mentionsDynamicReference,
  mentionsDynamicReferenceTo,
  mentionsMask,
  opensDynamicReferenceTo,
  usableRecordedName,
  valueMentionsDynamicReference,
} from '../../../src/deployment/secret-redaction/recorded-secrecy.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const HELPER = 'src/deployment/secret-redaction/recorded-secrecy.ts';

type Node = { type: string; start: number; end: number; [k: string]: unknown };

function isNode(v: unknown): v is Node {
  return typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';
}

function parseOrThrow(file: string, text: string): Node {
  const parsed = parseSync(file, text);
  if (parsed.errors.length > 0) throw new Error(`cannot parse ${file}: ${parsed.errors[0]!.message}`);
  return parsed.program as unknown as Node;
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...tsFiles(path));
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const GROUPS: Readonly<Record<string, readonly string[]>> = {
  'update compare and preflight': [
    'src/analyzer/diff-calculator',
    'src/analyzer/diff-calculator.ts',
    'src/analyzer/replacement-rules',
    'src/deployment/deploy-engine/update',
    'src/deployment/deploy-engine/update-in-place',
    'src/deployment/deploy-engine/update-policy.ts',
    'src/deployment/deploy-engine/replacement',
    'src/deployment/deploy-engine/read-provenance-moved.ts',
    'src/deployment/deploy-engine/noecho.ts',
    'src/deployment/deploy-engine/deploy-flow/plan-checks.ts',
    'src/deployment/export-change-guard.ts',
    'src/deployment/replacement-name-holder',
    'src/deployment/type-change-guard.ts',
    'src/deployment/recorded-identity-attributes.ts',
    'src/deployment/custom-resource-service-token.ts',
    'src/deployment/masked-property-fingerprints',
    'src/deployment/masked-baseline-recapture.ts',
    'src/provisioning/cloud-control/unapplied-update.ts',
    'src/cli/commands/recreate-downstream-consumers.ts',
  ],
  'rollback and drift': [
    'src/deployment/rollback-executor',
    'src/deployment/rollback-executor.ts',
    'src/deployment/deploy-engine/rollback',
    'src/deployment/deploy-engine/rollback.ts',
    'src/deployment/deploy-engine/execute/rollback-after-failure.ts',
    'src/deployment/inline-policy-claims/rollback-writers.ts',
    'src/cli/commands/rollback',
    'src/cli/commands/rollback.ts',
    'src/cli/commands/rollback-drop-failed.ts',
    'src/types/rollback-journal.ts',
    'src/analyzer/drift-calculator.ts',
    'src/analyzer/drift-normalize.ts',
    'src/analyzer/drift-principal-normalize.ts',
    'src/analyzer/drift-protocol-normalize.ts',
    'src/analyzer/drift-undeclared-grants.ts',
    'src/analyzer/drift-verbatim-paths.ts',
    'src/cli/commands/drift',
    'src/cli/commands/drift.ts',
    'src/cli/commands/state/refresh-observed-stack.ts',
    'src/cli/commands/state/refresh-observed.ts',
    'src/provisioning/drift-declared-projection.ts',
    'src/provisioning/providers/codebuild/drift.ts',
    'src/provisioning/providers/dynamodb-globaltable/drift.ts',
    'src/provisioning/providers/dynamodb-table/drift.ts',
    'src/provisioning/providers/ec2/drift.ts',
    'src/provisioning/providers/rds/drift.ts',
    'src/deployment/deploy-engine/deploy-flow/journal-at-start.ts',
    'src/state/unsettled-properties.ts',
    'src/state/token-free-state.ts',
    'src/cli/commands/state-refresh-observed.ts',
    'src/deployment/force-quit-journal.ts',
    'src/deployment/journaled-holder.ts',
    'src/deployment/nested-child-journal.ts',
    'src/deployment/cc-pending-requests.ts',
  ],
  'export and import, delete, nested child resolution and scrub': [
    'src/cli/commands/export',
    'src/cli/commands/export.ts',
    'src/cli/commands/import',
    'src/cli/commands/import.ts',
    'src/cli/commands/import-deployed-parameters.ts',
    'src/cli/commands/destroy',
    'src/cli/commands/destroy.ts',
    'src/cli/commands/destroy-runner',
    'src/cli/commands/destroy-runner.ts',
    'src/cli/commands/destroy-skip-message.ts',
    'src/cli/commands/scrub',
    'src/cli/commands/scrub.ts',
    'src/deployment/delete-guard-scope.ts',
    'src/deployment/delete-outcome.ts',
    'src/deployment/deleted-outside-cdkd.ts',
    'src/deployment/deleted-resource-remedy.ts',
    'src/deployment/deploy-engine/delete.ts',
    'src/deployment/deploy-engine/execute/removal-delete-kept.ts',
    'src/deployment/deploy-engine/nested-cleanup.ts',
    'src/deployment/deploy-engine/outputs.ts',
    'src/deployment/deploy-engine/outputs',
    'src/deployment/intrinsic-resolver/cross-stack',
    'src/deployment/intrinsic-resolver/stack-output.ts',
    'src/deployment/intrinsic-resolver/stack-output',
    'src/deployment/legacy-row-output-mask.ts',
    'src/deployment/nested-cleanup-scope.ts',
    'src/deployment/nested-output-templates.ts',
    'src/deployment/nested-ssm-name-check.ts',
    'src/deployment/nested-stack-tags.ts',
    'src/deployment/no-change-outputs-merge.ts',
    'src/deployment/noecho-delete-reresolution.ts',
    'src/deployment/output-value-preflight.ts',
    'src/deployment/outputs-export-alias.ts',
    'src/deployment/outputs-export-alias',
    'src/deployment/secret-redaction/nested-stack.ts',
    'src/deployment/secret-redaction/nested-stack',
    'src/deployment/secret-redaction/cross-stack.ts',
    'src/deployment/secret-redaction/redact-path/baseline-mask.ts',
    'src/deployment/secret-redaction/redact-state/scrub-record.ts',
    'src/provisioning/cloud-control/delete-guards.ts',
    'src/provisioning/cloud-control/delete-identity.ts',
    'src/provisioning/cloud-control/delete.ts',
    'src/provisioning/cloud-control/import.ts',
    'src/provisioning/providers/nested-stack',
    'src/provisioning/providers/custom-resource/delete.ts',
    'src/provisioning/providers/ssm-parameter/import.ts',
    'src/provisioning/redacted-delete-address.ts',
    'src/state/active-import-consumers.ts',
    'src/state/export-index-store.ts',
    'src/state/malformed-resources-bag/outputs.ts',
  ],
  'diff rendering and the cross-stack preview': [
    'src/cli/commands/diff.ts',
    'src/cli/commands/diff-recursive.ts',
    'src/cli/commands/diff-recursive',
    'src/analyzer/outputs-diff.ts',
    'src/analyzer/outputs-diff',
    'src/analyzer/cross-stack-preview.ts',
    'src/analyzer/security-diff.ts',
  ],
};

/** Keyed `<file>#<enclosing function>#<source text>`. */
const NOT_A_READER: Readonly<Record<string, { count: number; why: string }>> = {};

const SEARCHES = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'indexOf',
  'lastIndexOf',
  'search',
  'match',
  'matchAll',
  'split',
  'replace',
  'replaceAll',
  'localeCompare',
]);
const COLLECTION_SEARCHES = new Set(['includes', 'has', 'indexOf']);
const MARKER_TEXT = /\*\*\*|\{\{resolve/;
const MARKER_CONSTANT = /^(?:\*{3,4}|\{\{resolve:(?:[a-z-]+:)?)$/;
/** Pairs of marker and one-character variant: a pattern matching only the first names the marker. */
const MARKER_SAMPLES: ReadonlyArray<readonly [string, string]> = [
  ['***', '*+*'],
  ['"***"', '"*+*"'],
  ['a***b', 'a*+*b'],
  ['{{resolve:', '{{resolvX:'],
  ['{{resolve:ssm:/p}}', '{{resolvX:ssm:/p}}'],
  ['{{resolve:ssm-secure:/p}}', '{{resolvX:ssm-secure:/p}}'],
  ['{{resolve:secretsmanager:s:SecretString:k::}}', '{{resolvX:secretsmanager:s:SecretString:k::}}'],
];

function groupFiles(): string[] {
  const out = new Set<string>();
  for (const entries of Object.values(GROUPS)) {
    for (const entry of entries) {
      const abs = join(ROOT, entry);
      const files = entry.endsWith('.ts') ? [abs] : tsFiles(abs);
      if (files.length === 0) throw new Error(`group entry ${entry} holds no module`);
      for (const f of files) out.add(relative(ROOT, f).split('\\').join('/'));
    }
  }
  return [...out].sort();
}

function plusOperands(raw: unknown): unknown[] {
  const node = unwrap(raw);
  if (isNode(node) && node.type === 'BinaryExpression' && node['operator'] === '+') {
    return [...plusOperands(node['left']), ...plusOperands(node['right'])];
  }
  return [node];
}

function literalText(raw: unknown): string | undefined {
  const node = unwrap(raw);
  if (!isNode(node)) return undefined;
  if (node.type === 'Literal' && typeof node['value'] === 'string') return node['value'];
  if (node.type === 'TemplateLiteral') {
    const quasis = node['quasis'] as Node[];
    const exprs = node['expressions'] as unknown[];
    let out = '';
    for (let i = 0; i < quasis.length; i++) {
      const cooked = (quasis[i]!['value'] as { cooked?: string }).cooked;
      if (cooked === undefined) return undefined;
      out += cooked;
      if (i < exprs.length) {
        const part = literalText(exprs[i]);
        if (part === undefined) return undefined;
        out += part;
      }
    }
    return out;
  }
  if (node.type === 'TaggedTemplateExpression') {
    const tag = unwrap(node['tag']);
    const quasi = node['quasi'] as Node;
    if (
      isNode(tag) &&
      tag.type === 'MemberExpression' &&
      isNode(tag['object']) &&
      tag['object']['name'] === 'String' &&
      memberName(tag) === 'raw' &&
      (quasi['expressions'] as unknown[]).length === 0
    ) {
      return ((quasi['quasis'] as Node[])[0]!['value'] as { raw: string }).raw;
    }
    return undefined;
  }
  if (node.type === 'BinaryExpression' && node['operator'] === '+') {
    const left = literalText(node['left']);
    const right = left === undefined ? undefined : literalText(node['right']);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (node.type === 'CallExpression') {
    const callee = unwrap(node['callee']);
    if (!isNode(callee)) return undefined;
    const name = memberName(callee);
    const args = node['arguments'] as unknown[];
    const parts = (list: unknown[]): string[] | undefined => {
      const out: string[] = [];
      for (const item of list) {
        const t = literalText(item);
        if (t === undefined) return undefined;
        out.push(t);
      }
      return out;
    };
    const object = unwrap(callee['object']);
    if (name === 'join' && isNode(object) && object.type === 'ArrayExpression') {
      const elements = parts(object['elements'] as unknown[]);
      const separator = args.length === 0 ? ',' : literalText(args[0]);
      return elements === undefined || separator === undefined ? undefined : elements.join(separator);
    }
    if (name === 'repeat' && isNode(args[0]) && typeof (args[0] as Node)['value'] === 'number') {
      const base = literalText(object);
      const times = (args[0] as Node)['value'] as number;
      return base === undefined || !Number.isInteger(times) || times < 0 || times > 64 ? undefined : base.repeat(times);
    }
    if (name === 'concat') {
      const base = literalText(object);
      const rest = parts(args);
      return base === undefined || rest === undefined ? undefined : base + rest.join('');
    }
  }
  return undefined;
}

function literalRuns(raw: unknown): string[] {
  const node = unwrap(raw);
  if (!isNode(node)) return [];
  const whole = literalText(node);
  if (whole !== undefined) return [whole];
  const pieces: Array<string | undefined> = [];
  if (node.type === 'TemplateLiteral') {
    const quasis = node['quasis'] as Node[];
    const exprs = node['expressions'] as unknown[];
    quasis.forEach((q, i) => {
      pieces.push((q['value'] as { cooked?: string }).cooked ?? '');
      if (i < exprs.length) pieces.push(literalText(exprs[i]));
    });
  } else if (node.type === 'BinaryExpression' && node['operator'] === '+') {
    for (const operand of plusOperands(node)) pieces.push(literalText(operand));
  } else {
    return [];
  }
  const runs: string[] = [];
  let run: string | undefined;
  for (const piece of pieces) {
    if (piece === undefined) {
      if (run !== undefined) runs.push(run);
      run = undefined;
    } else {
      run = (run ?? '') + piece;
    }
  }
  if (run !== undefined) runs.push(run);
  return runs;
}

/** A marker never holds a space, so a run with whitespace is prose. */
function spellsMarkerToken(node: unknown): boolean {
  return literalRuns(node).some((run) => MARKER_TEXT.test(run) && !/\s/.test(run));
}

function spellsMarkerLiteral(node: unknown): boolean {
  return literalRuns(node).some((run) => MARKER_TEXT.test(run));
}

/** One character (`*`, `{`) is not a fragment: IAM wildcards and brace tests spell it too. */
function isMarkerFragment(raw: unknown): boolean {
  return literalRuns(raw).some(
    (text) =>
      text.length >= 2 &&
      (/^\*{2,}$/.test(text) || '{{resolve:'.startsWith(text) || /^\{{0,2}resolve:/.test(text))
  );
}

type ModuleBinding = { readonly name: string; readonly init: unknown };

function moduleBindings(abs: string, text: string): ModuleBinding[] {
  const out: ModuleBinding[] = [];
  for (const stmt of parseOrThrow(abs, text)['body'] as Node[]) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? (stmt['declaration'] as Node | null) : stmt;
    if (decl?.type !== 'VariableDeclaration') continue;
    for (const d of decl['declarations'] as Node[]) {
      if (!isNode(d['id']) || d['id'].type !== 'Identifier') continue;
      out.push({ name: d['id']['name'] as string, init: d['init'] });
    }
  }
  return out;
}

const moduleBindingsCache = new Map<string, { text: string; result: readonly ModuleBinding[] }>();
function cachedModuleBindings(abs: string, text: string): readonly ModuleBinding[] {
  const hit = moduleBindingsCache.get(abs);
  if (hit !== undefined && hit.text === text) return hit.result;
  const result = moduleBindings(abs, text);
  moduleBindingsCache.set(abs, { text, result });
  return result;
}

function markerNames(extraModules: Readonly<Record<string, string>> = {}): Set<string> {
  const names = new Set(['SECRET_MASK']);
  const aliases: Array<{ name: string; init: unknown }> = [];
  const isConstant = (n: unknown): boolean => {
    const t = literalText(n);
    return t !== undefined && MARKER_CONSTANT.test(t);
  };
  const namesMarker = (raw: unknown): boolean => {
    const n = unwrap(raw);
    if (!isNode(n)) return false;
    if (isConstant(n)) return true;
    if (n.type === 'Identifier') return names.has(n['name'] as string);
    if (n.type === 'MemberExpression' && n['computed'] !== true && isNode(n['property'])) {
      return names.has(n['property']['name'] as string);
    }
    if (n.type === 'ArrayExpression') return (n['elements'] as unknown[]).some(namesMarker);
    if (n.type === 'TemplateLiteral' || (n.type === 'BinaryExpression' && n['operator'] === '+')) {
      const parts = n.type === 'TemplateLiteral' ? (n['expressions'] as unknown[]) : plusOperands(n);
      return parts.some(namesMarker) && literalRuns(n).every((run) => !/\s/.test(run));
    }
    if (n.type === 'NewExpression' && isNode(n['callee']) && n['callee']['name'] === 'Set') {
      return namesMarker((n['arguments'] as unknown[])[0]);
    }
    return false;
  };
  const modules = [...tsFiles(join(ROOT, 'src')), ...Object.keys(extraModules).map((rel) => join(ROOT, rel))];
  for (const abs of modules) {
    const rel = relative(ROOT, abs).split('\\').join('/');
    if (rel === HELPER) continue;
    // No text prefilter: a folded constant (`'{{' + 'resolve:'`) spells no marker in its source.
    const text = extraModules[rel] ?? readFileSync(abs, 'utf8');
    aliases.push(...cachedModuleBindings(abs, text));
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const { name, init } of aliases) {
      if (!names.has(name) && namesMarker(init)) {
        names.add(name);
        grew = true;
      }
    }
  }
  return names;
}

function patternNamesMarker(pattern: string, flags: string): boolean {
  let re: RegExp;
  try {
    re = new RegExp(pattern, flags.replace(/[gy]/g, ''));
  } catch {
    return false;
  }
  return MARKER_SAMPLES.some(([marker, near]) => re.test(marker) && !re.test(near));
}

function memberName(callee: Node): string | undefined {
  if (callee.type !== 'MemberExpression') return undefined;
  const property = callee['property'] as Node;
  if (callee['computed'] === true) return literalText(property);
  return property.type === 'Identifier' ? (property['name'] as string) : undefined;
}

function unwrap(node: unknown): unknown {
  let n = node;
  while (
    isNode(n) &&
    ['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(n.type)
  ) {
    n = n['expression'];
  }
  return n;
}

function aliasesIn(program: Node, names: ReadonlySet<string>): Set<string> {
  const local = new Set(names);
  const nameOf = (n: unknown): string | undefined =>
    isNode(n) ? ((n['name'] as string | undefined) ?? literalText(n)) : undefined;
  const visit = (node: Node): void => {
    if (node.type === 'ImportSpecifier') {
      const imported = nameOf(node['imported']);
      const as = nameOf(node['local']);
      if (imported !== undefined && as !== undefined && names.has(imported)) local.add(as);
    }
    if (node.type === 'ObjectPattern') {
      for (const prop of node['properties'] as Node[]) {
        if (prop.type !== 'Property') continue;
        const key = nameOf(prop['key']);
        const value = unwrap(prop['value']);
        const as = isNode(value) && value.type === 'AssignmentPattern' ? nameOf(value['left']) : nameOf(value);
        if (key !== undefined && as !== undefined && names.has(key)) local.add(as);
      }
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) visit(c);
      } else if (isNode(v)) {
        visit(v);
      }
    }
  };
  visit(program);
  return local;
}

const FUNCTION_TYPES = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'];

function sameFileFunctions(program: Node): Map<string, Node> {
  const helpers = new Map<string, Node>();
  const find = (node: Node): void => {
    if (node.type === 'FunctionDeclaration' && isNode(node['id'])) helpers.set(node['id']['name'] as string, node);
    if (
      node.type === 'VariableDeclarator' &&
      isNode(node['id']) &&
      node['id'].type === 'Identifier' &&
      isNode(node['init']) &&
      FUNCTION_TYPES.includes((node['init'] as Node).type)
    ) {
      helpers.set(node['id']['name'] as string, node['init'] as Node);
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) find(c);
      } else if (isNode(v)) {
        find(v);
      }
    }
  };
  find(program);
  return helpers;
}

function handTestsIn(file: string, text: string, globalNames: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const program = parseOrThrow(file, text);
  const names = aliasesIn(program, globalNames);
  const maskWalkers = aliasesIn(program, new Set(['carriesSecretMask']));
  const isMarker = (raw: unknown): boolean => {
    const node = unwrap(raw);
    if (!isNode(node)) return false;
    if (node.type === 'Identifier') return names.has(node['name'] as string);
    if (node.type === 'MemberExpression' && node['computed'] !== true && isNode(node['property'])) {
      if (names.has(node['property']['name'] as string)) return true;
    }
    if (node.type === 'TemplateLiteral' && (node['expressions'] as unknown[]).some(isMarker)) return true;
    if (node.type === 'BinaryExpression' && node['operator'] === '+' && plusOperands(node).some(isMarker)) return true;
    if (node.type === 'ConditionalExpression') return isMarker(node['consequent']) || isMarker(node['alternate']);
    if (node.type === 'LogicalExpression') return isMarker(node['left']) || isMarker(node['right']);
    return spellsMarkerLiteral(node);
  };
  // A `??`/`||` fallback to a marker is an alias; a ternary that only MAY yield one is a value.
  const isAlias = (raw: unknown): boolean => {
    const node = unwrap(raw);
    if (!isNode(node)) return false;
    if (node.type === 'Identifier' || node.type === 'MemberExpression') return isMarker(node);
    if (node.type === 'TemplateLiteral' || (node.type === 'BinaryExpression' && node['operator'] === '+')) {
      return isMarker(node) && literalRuns(node).every((run) => !/\s/.test(run));
    }
    if (node.type === 'LogicalExpression' && ['??', '||'].includes(node['operator'] as string)) {
      return isAlias(node['right']) || spellsMarkerToken(node['right']);
    }
    if (node.type === 'ConditionalExpression') {
      const branch = (b: unknown): boolean => isAlias(b) || spellsMarkerToken(b);
      return branch(node['consequent']) && branch(node['alternate']);
    }
    return false;
  };
  const isMarkerOrFragment = (raw: unknown): boolean => {
    const node = unwrap(raw);
    if (isNode(node) && node.type === 'ConditionalExpression') {
      return isMarkerOrFragment(node['consequent']) || isMarkerOrFragment(node['alternate']);
    }
    if (isNode(node) && node.type === 'LogicalExpression') {
      return isMarkerOrFragment(node['left']) || isMarkerOrFragment(node['right']);
    }
    return isMarker(node) || isMarkerFragment(node);
  };
  const holdsMarker = (raw: Node): boolean => {
    const node = unwrap(raw) as Node;
    if (node.type === 'Identifier') return names.has(node['name'] as string);
    if (node.type === 'ArrayExpression') return (node['elements'] as unknown[]).some(isMarkerOrFragment);
    if (node.type === 'NewExpression' && isNode(node['callee']) && node['callee']['name'] === 'Set') {
      const first = (node['arguments'] as Node[])[0];
      return first !== undefined && first.type === 'ArrayExpression' && holdsMarker(first);
    }
    return false;
  };
  const comparators = sameFileFunctions(program);
  const comparedParams = new Map<Node, Set<number>>();
  const comparesParam = (helper: Node, index: number): boolean => {
    const known = comparedParams.get(helper);
    if (known !== undefined) return known.has(index);
    const found = new Set<number>();
    const params = (helper['params'] as unknown[]).map((p) => {
      const n = unwrap(p);
      const left = isNode(n) && n.type === 'AssignmentPattern' ? unwrap(n['left']) : n;
      return isNode(left) && left.type === 'Identifier' ? (left['name'] as string) : undefined;
    });
    const isParam = (raw: unknown, name: string): boolean => {
      const n = unwrap(raw);
      return isNode(n) && n.type === 'Identifier' && n['name'] === name;
    };
    const scan = (node: Node): void => {
      params.forEach((name, i) => {
        if (name === undefined) return;
        const hit =
          (node.type === 'BinaryExpression' &&
            ['===', '!==', '==', '!='].includes(node['operator'] as string) &&
            (isParam(node['left'], name) || isParam(node['right'], name))) ||
          (node.type === 'SwitchCase' && isParam(node['test'], name)) ||
          (node.type === 'CallExpression' &&
            SEARCHES.has(memberName(node['callee'] as Node) ?? '') &&
            (isParam((node['arguments'] as unknown[])[0], name) ||
              isParam((node['callee'] as Node)['object'], name)));
        if (hit) found.add(i);
      });
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) {
          for (const c of v) if (isNode(c)) scan(c);
        } else if (isNode(v)) {
          scan(v);
        }
      }
    };
    scan(helper['body'] as Node);
    comparedParams.set(helper, found);
    return found.has(index);
  };
  const walk = (node: Node, fn: string): void => {
    if (node.type === 'ImportDeclaration') return;
    let here = fn;
    if (node.type === 'FunctionDeclaration' && isNode(node['id'])) here = node['id']['name'] as string;
    if (
      node.type === 'VariableDeclarator' &&
      isNode(node['id']) &&
      isNode(node['init']) &&
      ['ArrowFunctionExpression', 'FunctionExpression'].includes((node['init'] as Node).type)
    ) {
      here = (node['id'] as Node)['name'] as string;
    }
    if (node.type === 'MethodDefinition' && isNode(node['key'])) here = (node['key'] as Node)['name'] as string;
    if (
      node.type === 'Property' &&
      isNode(node['key']) &&
      isNode(node['value']) &&
      ['ArrowFunctionExpression', 'FunctionExpression'].includes((node['value'] as Node).type)
    ) {
      here = ((node['key'] as Node)['name'] as string | undefined) ?? here;
    }
    const flag = (): void => {
      out.push(`${file}#${here}#${text.slice(node.start, node.end).replace(/\s+/g, ' ')}`);
    };
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node['operator'] as string)) {
      if (isMarkerOrFragment(node['left']) || isMarkerOrFragment(node['right'])) flag();
    }
    if (node.type === 'SwitchCase' && isMarkerOrFragment(node['test'])) flag();
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node['callee'] as Node;
      const args = node['arguments'] as Node[];
      const name = memberName(callee);
      if (node.type === 'CallExpression' && name !== undefined && SEARCHES.has(name) && isMarkerOrFragment(args[0])) flag();
      else if (node.type === 'CallExpression' && name !== undefined && SEARCHES.has(name) && isMarker(callee['object'])) flag();
      else if (name !== undefined && COLLECTION_SEARCHES.has(name) && holdsMarker(callee['object'] as Node)) flag();
      else if (
        callee.type === 'MemberExpression' &&
        isNode(callee['object']) &&
        callee['object']['name'] === 'Object' &&
        name === 'is' &&
        args.some(isMarkerOrFragment)
      ) {
        flag();
      } else if (
        node.type === 'CallExpression' &&
        callee.type === 'Identifier' &&
        comparators.has(callee['name'] as string) &&
        args.some((arg, i) => isMarkerOrFragment(arg) && comparesParam(comparators.get(callee['name'] as string)!, i))
      ) {
        flag();
      } else if (callee.type === 'Identifier' && callee['name'] === 'RegExp') {
        const first = args[0];
        const pattern = literalText(first);
        if ((first !== undefined && isMarker(first)) || (pattern !== undefined && patternNamesMarker(pattern, literalText(args[1]) ?? ''))) {
          flag();
        }
      }
    }
    if (node.type === 'Identifier' && maskWalkers.has(node['name'] as string)) flag();
    if (node.type === 'Literal' && typeof node['regex'] === 'object' && node['regex'] !== null) {
      const { pattern, flags } = node['regex'] as { pattern: string; flags: string };
      if (patternNamesMarker(pattern, flags)) flag();
    }
    if (
      node.type === 'VariableDeclarator' &&
      (spellsMarkerToken(node['init']) ||
        (isNode(node['init']) &&
          (node['init'] as Node).type === 'ArrayExpression' &&
          ((node['init'] as Node)['elements'] as unknown[]).some(spellsMarkerToken)))
    ) {
      flag();
      if (isNode(node['id']) && node['id'].type === 'Identifier') names.add(node['id']['name'] as string);
    } else if (node.type === 'VariableDeclarator' && isNode(node['id']) && node['id'].type === 'Identifier') {
      if (isMarkerFragment(node['init'])) {
        flag();
        names.add(node['id']['name'] as string);
      } else if (isAlias(node['init']) || (isNode(node['init']) && holdsMarker(node['init'] as Node))) {
        names.add(node['id']['name'] as string);
      }
    }
    if (node.type === 'AssignmentPattern' && isNode(node['left']) && node['left'].type === 'Identifier') {
      if (isAlias(node['right'])) names.add(node['left']['name'] as string);
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) walk(c, here);
      } else if (isNode(v)) {
        walk(v, here);
      }
    }
  };
  walk(program, '<module>');
  return out;
}

const TEXT_PREDICATES = new Set([
  'isMaskLeaf',
  'holdsMaskLeaf',
  'mentionsMask',
  'mentionsMaskedIdSegment',
  'mentionsDynamicReference',
  'valueMentionsDynamicReference',
  'mentionsDynamicReferenceTo',
  'opensDynamicReferenceTo',
  'countDynamicReferenceOpenings',
  'dynamicReferenceOpeners',
  'isMaskRun',
  'carriesSecretMask',
]);
const RECORD_FIELDS = new Set(['properties', 'attributes', 'observedProperties']);

function readsRecordField(raw: unknown): boolean {
  if (!isNode(raw)) return false;
  if (raw.type === 'MemberExpression' && isNode(raw['property'])) {
    const key = raw['computed'] === true ? literalText(raw['property']) : (raw['property']['name'] as string);
    if (key !== undefined && RECORD_FIELDS.has(key)) return true;
  }
  if (raw.type === 'Identifier' && RECORD_FIELDS.has(raw['name'] as string)) return true;
  return Object.values(raw).some((v) => (Array.isArray(v) ? v.some(readsRecordField) : readsRecordField(v)));
}

interface OutgoingBagCall {
  readonly module: string;
  readonly name: string;
  readonly index: number;
}

function importedModule(file: string, source: string): string | undefined {
  if (!source.startsWith('.')) return undefined;
  const parts = file.split('/').slice(0, -1);
  for (const part of source.replace(/\.js$/, '.ts').split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  const path = parts.join('/');
  return path.endsWith('.ts') ? path : `${path}.ts`;
}

function recordFieldTextReadsIn(
  file: string,
  text: string,
  deep = false,
  seeds: ReadonlyMap<string, ReadonlySet<number>> = new Map(),
  program: Node = parseOrThrow(file, text)
): { hits: string[]; outgoing: OutgoingBagCall[] } {
  const out: string[] = [];
  const outgoing: OutgoingBagCall[] = [];
  const FUNCTIONS = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'];
  const patternNames = (pattern: unknown): string[] => {
    const p = unwrap(pattern);
    if (!isNode(p)) return [];
    if (p.type === 'Identifier') return [p['name'] as string];
    if (p.type === 'AssignmentPattern') return patternNames(p['left']);
    if (p.type === 'RestElement') return patternNames(p['argument']);
    if (p.type === 'ArrayPattern') return (p['elements'] as unknown[]).flatMap(patternNames);
    if (p.type === 'ObjectPattern') {
      return (p['properties'] as Node[]).flatMap((prop) =>
        prop.type === 'RestElement' ? patternNames(prop['argument']) : patternNames(prop['value'])
      );
    }
    return [];
  };
  const scopes = new Map<Node, { copies: Map<string, unknown[]>; params: Set<string> }>();
  const scopeOf = (scope: Node): { copies: Map<string, unknown[]>; params: Set<string> } => {
    const known = scopes.get(scope);
    if (known !== undefined) return known;
    const copies = new Map<string, unknown[]>();
    const bind = (pattern: unknown, init: unknown): void => {
      for (const name of patternNames(pattern)) copies.set(name, [...(copies.get(name) ?? []), init]);
    };
    const collect = (node: Node): void => {
      if (node !== scope && FUNCTIONS.includes(node.type)) return;
      if (node.type === 'VariableDeclarator') bind(node['id'], node['init']);
      if ((node.type === 'ForOfStatement' || node.type === 'ForInStatement') && isNode(node['left'])) {
        const left = node['left'];
        const targets = left.type === 'VariableDeclaration' ? (left['declarations'] as Node[]).map((d) => d['id']) : [left];
        for (const target of targets) bind(target, node['right']);
      }
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) {
          for (const c of v) if (isNode(c)) collect(c);
        } else if (isNode(v)) {
          collect(v);
        }
      }
    };
    collect(scope);
    const params = new Set(FUNCTIONS.includes(scope.type) ? (scope['params'] as unknown[]).flatMap(patternNames) : []);
    const found = { copies, params };
    scopes.set(scope, found);
    return found;
  };
  const namesRead = (raw: unknown): string[] => {
    const n = unwrap(raw);
    if (!isNode(n)) return [];
    if (n.type === 'Identifier') return [n['name'] as string];
    if (n.type === 'MemberExpression') {
      return [...namesRead(n['object']), ...(n['computed'] === true ? namesRead(n['property']) : [])];
    }
    if (FUNCTIONS.includes(n.type)) return [];
    return Object.entries(n).flatMap(([key, v]) =>
      key === 'key' && n.type === 'Property' ? [] : Array.isArray(v) ? v.flatMap(namesRead) : namesRead(v)
    );
  };
  const helpers = sameFileFunctions(program);
  const recordParams = new Map<Node, Set<string>>();
  const markParam = (helper: Node, index: number): boolean => {
    const names = patternNames((helper['params'] as unknown[])[index]);
    const set = recordParams.get(helper) ?? new Set<string>();
    const before = set.size;
    for (const name of names) set.add(name);
    recordParams.set(helper, set);
    return set.size > before;
  };
  for (const [name, indexes] of seeds) {
    const helper = helpers.get(name);
    if (helper !== undefined) for (const index of indexes) markParam(helper, index);
  }
  const copiedFromRecord = (name: string, chain: readonly Node[], seen: Set<string> = new Set()): boolean => {
    for (let i = chain.length - 1; i >= 0; i--) {
      const { copies, params } = scopeOf(chain[i]!);
      const inits = copies.get(name);
      if (inits !== undefined) {
        const key = `${chain[i]!.start}:${name}`;
        if (seen.has(key)) return false;
        seen.add(key);
        if (!deep) return inits.some(readsRecordField);
        const scope = chain.slice(0, i + 1);
        return inits.some((init) => readsRecordField(init) || namesRead(init).some((n) => copiedFromRecord(n, scope, seen)));
      }
      if (params.has(name)) return recordParams.get(chain[i]!)?.has(name) === true;
    }
    return false;
  };
  const readsRecordIn = (arg: unknown, chain: readonly Node[]): boolean =>
    readsRecordField(arg) || namesRead(arg).some((name) => copiedFromRecord(name, chain));
  const findBagCalls = (node: Node, chain: readonly Node[]): boolean => {
    let changed = false;
    const inChain = FUNCTIONS.includes(node.type) ? [...chain, node] : chain;
    if (node.type === 'CallExpression' && isNode(node['callee']) && node['callee'].type === 'Identifier') {
      const helper = helpers.get(node['callee']['name'] as string);
      if (helper !== undefined) {
        (node['arguments'] as unknown[]).forEach((arg, i) => {
          if ((deep ? readsRecordIn(arg, inChain) : readsRecordField(arg)) && markParam(helper, i)) changed = true;
        });
      }
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c) && findBagCalls(c, inChain)) changed = true;
      } else if (isNode(v) && findBagCalls(v, inChain)) {
        changed = true;
      }
    }
    return changed;
  };
  let unsettled = findBagCalls(program, [program]);
  for (let round = 0; deep && unsettled; round++) {
    if (round === 32) throw new Error(`${file}: the helper reach did not settle in 32 rounds`);
    unsettled = findBagCalls(program, [program]);
  }
  const imported = new Map<string, { module: string; name: string }>();
  for (const statement of program['body'] as Node[]) {
    if (statement.type !== 'ImportDeclaration' || !isNode(statement['source'])) continue;
    const module = importedModule(file, statement['source']['value'] as string);
    if (module === undefined) continue;
    for (const spec of statement['specifiers'] as Node[]) {
      if (spec.type !== 'ImportSpecifier' || !isNode(spec['local']) || !isNode(spec['imported'])) continue;
      const name = (spec['imported']['name'] ?? spec['imported']['value']) as string;
      imported.set(spec['local']['name'] as string, { module, name });
    }
  }
  const walk = (node: Node, fn: string, chain: readonly Node[]): void => {
    let here = fn;
    const inChain = FUNCTIONS.includes(node.type) ? [...chain, node] : chain;
    if (node.type === 'FunctionDeclaration' && isNode(node['id'])) here = node['id']['name'] as string;
    if (
      node.type === 'VariableDeclarator' &&
      isNode(node['id']) &&
      isNode(node['init']) &&
      ['ArrowFunctionExpression', 'FunctionExpression'].includes((node['init'] as Node).type)
    ) {
      here = (node['id'] as Node)['name'] as string;
    }
    if (node.type === 'MethodDefinition' && isNode(node['key'])) here = (node['key'] as Node)['name'] as string;
    if (node.type === 'CallExpression' && isNode(node['callee']) && node['callee'].type === 'Identifier') {
      const target = deep ? imported.get(node['callee']['name'] as string) : undefined;
      if (target !== undefined) {
        (node['arguments'] as unknown[]).forEach((arg, index) => {
          if (readsRecordIn(arg, inChain)) outgoing.push({ ...target, index });
        });
      }
    }
    if (node.type === 'CallExpression' && isNode(node['callee'])) {
      const callee = node['callee'];
      const name =
        callee.type === 'Identifier'
          ? (callee['name'] as string)
          : callee.type === 'MemberExpression' && isNode(callee['property'])
            ? (callee['property']['name'] as string)
            : undefined;
      if (name !== undefined && TEXT_PREDICATES.has(name) && (node['arguments'] as unknown[]).some((arg) => readsRecordIn(arg, inChain))) {
        out.push(`${file}#${here}#${text.slice(node.start, node.end).replace(/\s+/g, ' ')}`);
      }
      else if (
        callee.type === 'MemberExpression' &&
        readsRecordIn(callee['object'], inChain) &&
        (node['arguments'] as unknown[]).some(
          (arg) => isNode(arg) && arg.type === 'Identifier' && TEXT_PREDICATES.has(arg['name'] as string)
        )
      ) {
        out.push(`${file}#${here}#${text.slice(node.start, node.end).replace(/\s+/g, ' ')}`);
      }
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) walk(c, here, inChain);
      } else if (isNode(v)) {
        walk(v, here, inChain);
      }
    }
  };
  walk(program, '<module>', [program]);
  return { hits: out, outgoing };
}

const BOTH = 'reads the provenance field already, and the text narrows it to the positions that still hold the mask; `masked` from the field alone would change the verdict';
const INVERSE = 'skips what already IS the mask and masks the rest: a wider `masked` would mask LESS';
// Provenance would CHANGE (not just widen) these verdicts, or no record is in hand; moving one
// needs its own decision.
const READS_RECORD_TEXT: Readonly<Record<string, { count: number; why: string }>> = {
  'src/provisioning/providers/nested-stack/outputs.ts#readChildOutputsAsAttributes#mentionsMask(value)': {
    count: 1,
    why: 'go-to-k/cdkd#9160: a hit EXCLUDES the output from the names that stay readable, so it is judged as any other text',
  },
  'src/provisioning/providers/nested-stack/outputs.ts#readChildOutputsAsAttributes#mentionsDynamicReference(value)': {
    count: 1,
    why: 'go-to-k/cdkd#9160: a hit EXCLUDES the output from the names that stay readable, so it is judged as any other text',
  },
  'src/deployment/rollback-executor/plan/classify.ts#movesHiddenByMasks#holdsMaskLeaf(current.properties[key])': {
    count: 1,
    why: 'go-to-k/cdkd#9160: needs a moved key as well; a hit replays the operation where this process holds the earlier value, or names the property in a warning; it never unmasks',
  },
  'src/deployment/deploy-engine/rollback/adopt-orphans.ts#redactOperationsForJournal#holdsMaskLeaf(before)': {
    count: 1,
    why: 'go-to-k/cdkd#9160: a hit WRITES the names of the changed properties to the journal, never a value',
  },
  'src/deployment/deploy-engine/rollback/adopt-orphans.ts#redactOperationsForJournal#holdsMaskLeaf((before as Record<string, unknown>)[key])': {
    count: 1,
    why: 'go-to-k/cdkd#9160: a hit WRITES the name of a changed property to the journal, never a value',
  },
  "src/analyzer/moved-grants.ts#comparedWith#mentionsMask(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9340: a masked record cannot show whether a secret moved; the verdict never holds the value",
  },
  "src/deployment/deploy-engine/observed-capture-unapplied.ts#comparableRecordedValue#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#8610: a hit EXCLUDES the key from the unapplied-write comparison (the capture names nothing, drift adds no change), so the key keeps its pre-#8610 treatment; it never unmasks or prints a value",
  },
  "src/deployment/deploy-engine/observed-capture-unapplied.ts#comparableRecordedValue#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#8610: a hit EXCLUDES the key from the unapplied-write comparison (the capture names nothing, drift adds no change), so the key keeps its pre-#8610 treatment; it never unmasks or prints a value",
  },
  "src/deployment/deploy-engine/observed-capture-unapplied.ts#comparableRecordedValue#mentionsMaskedIdSegment(value)": {
    count: 1,
    why: "go-to-k/cdkd#8610: a hit EXCLUDES the key from the unapplied-write comparison (the capture names nothing, drift adds no change), so the key keeps its pre-#8610 treatment; it never unmasks or prints a value",
  },
  'src/deployment/create-only-credential-reads.ts#producerHoldsOnlyMask#holdsMaskLeaf(recorded)': {
    count: 1,
    why: "go-to-k/cdkd#8832: an AccessKey's own SecretAccessKey attribute, which cdkd records only as the mask; a mask (or no value) means the credential cannot be served, so a hit only REFUSES the reader (fails closed)",
  },
  'src/deployment/create-only-credential-reads.ts#readerUpdateLeavesUnsent#holdsMaskLeaf(recorded)': {
    count: 1,
    why: 'go-to-k/cdkd#8832: the reader property must hold the mask AND both masked-property fingerprints to be proven unchanged; a missing mask only refuses the update (fails closed)',
  },
  "src/deployment/rollback-executor/replay-noecho.ts#substituteMarkedNoEchoLeaves#holdsMaskLeaf(valueAtCoordinate(live.properties, ['SecretString']))": {
    count: 1,
    why: 'go-to-k/cdkd#8832: a SecretString masked on both sides of an in-place revert was never sent; only an exact mask-to-mask match skips the readback, anything else reads AWS as before',
  },
  'src/deployment/earlier-masked-inputs.ts#settleEarlierInputs#holdsMaskLeaf(properties[key])': {
    count: 1,
    why: 'which properties are compared by the fingerprint of their inputs: one without a mask is compared by its value',
  },
  'src/deployment/nested-unsent-references.ts#holdsSentNoEchoText#holdsMaskLeaf(properties[key])': {
    count: 1,
    why: 'which properties need a MAC check: a property without the mask holds no NoEcho value',
  },
  'src/deployment/rollback-executor/unrestorable-credential.ts#unrestorableCredentialProducers#holdsMaskLeaf(valueAtCoordinate(baseline.properties, coordinate))': {
    count: 1,
    why: 'go-to-k/cdkd#8832: a reader baseline holding the mask at a noEchoLeaves coordinate cannot be restored once its producer copy is discarded; a hit only REFUSES the revert (fails closed)',
  },
  'src/deployment/rollback-executor/unrestorable-credential.ts#unrestorableCredentialProducers#holdsMaskLeaf(baseline.properties)': {
    count: 1,
    why: 'go-to-k/cdkd#8832: a reader baseline holding the mask anywhere (an attribute a parameter names records no coordinate) cannot be restored once its producer copy is discarded; a hit only REFUSES the revert (fails closed)',
  },
  'src/deployment/secret-redaction/create-only-credential-copies.ts#walk#holdsMaskLeaf(attr)': {
    count: 1,
    why: 'go-to-k/cdkd#8832: collects a create-only credential still held in plaintext (a legacy record) as a needle to mask; an already-masked attribute is no needle',
  },
  'src/cli/commands/drift/redaction.ts#withReadBackSpelling#valueMentionsDynamicReference(record.properties?.[key])': {
    count: 1,
    why: 'a definition holding a plain reference may be masked for another cause than the marks name',
  },
  'src/cli/commands/drift/revert-sibling.ts#holdsRedaction#holdsMaskLeaf(value)': {
    count: 1,
    why: "go-to-k/cdkd#8605: another stack's writer record as the sibling map carries it (no provenance fields in hand); any mask or reference counts as possibly naming the resource, so a hit only REFUSES the revert (fails closed)",
  },
  'src/cli/commands/drift/revert-sibling.ts#holdsRedaction#valueMentionsDynamicReference(value)': {
    count: 1,
    why: "go-to-k/cdkd#8605: another stack's writer record as the sibling map carries it (no provenance fields in hand); any mask or reference counts as possibly naming the resource, so a hit only REFUSES the revert (fails closed)",
  },
  'src/provisioning/event-bus-statements.ts#holdsRedaction#holdsMaskLeaf(value)': {
    count: 1,
    why: "go-to-k/cdkd#9082: another writer's record as the sibling map carries it (no provenance fields in hand); a hit only leaves the bus policy uncompared, as every state write drops the policy beside such a record",
  },
  'src/provisioning/event-bus-statements.ts#holdsRedaction#valueMentionsDynamicReference(value)': {
    count: 1,
    why: "go-to-k/cdkd#9082: another writer's record as the sibling map carries it (no provenance fields in hand); a hit only leaves the bus policy uncompared, as every state write drops the policy beside such a record",
  },
  'src/cli/commands/export/import-plan.ts#buildImportPlan#holdsMaskLeaf(stateEntry.properties)': {
    count: 2,
    why: 'the whole-bag blocker beside the noEchoLeaves-only exception; a provenance answer per key would refuse records the exception admits',
  },
  'src/cli/commands/export/import-plan.ts#buildImportPlan#holdsMaskLeaf(withoutCoordinates(stateEntry.properties, noEchoLeaves))': {
    count: 1,
    why: 'asks whether a mask sits OUTSIDE the noEchoLeaves coordinates, which no provenance field answers',
  },
  'src/cli/commands/import/resolve-properties.ts#resolveImportedProperties#holdsMaskLeaf(resource.properties)': {
    count: 1,
    why: 'asks only whether the redaction this import just ran masked a value whole, before any provenance field for it exists; a hit refuses the observed baseline',
  },
  'src/cli/commands/import/deployed-only.ts#idReadsSecret#valueMentionsDynamicReference(properties)': {
    count: 1,
    why: 'a CloudFormation deployed template row, not a record: no provenance field is in hand (go-to-k/cdkd#7402)',
  },
  "src/cli/commands/export/phase1-references.ts#ownPositionRefusal#mentionsDynamicReference(JSON.stringify(templateProperty) ?? '')": {
    count: 1,
    why: 'go-to-k/cdkd#7445: the TEMPLATE property, not a record; a hit REFUSES writing the recorded value into the phase-1 template, after the provenance answer (recordedSecrecyOf) already ran',
  },
  'src/cli/commands/import/stack-state.ts#reimportedAttributes#holdsMaskLeaf(attributes[key])': { count: 1, why: BOTH },
  'src/cli/commands/import/stack-state.ts#withDeclaredNoEchoMasked#holdsMaskLeaf(attributes[name])': { count: 1, why: INVERSE },
  'src/cli/commands/import/stack-state.ts#noEchoAttributeNamesCarried#holdsMaskLeaf(attributes[name])': { count: 1, why: BOTH },
  'src/deployment/cc-pending-requests.ts#holdsSecretReference#holdsMaskLeaf(properties)': {
    count: 1,
    why: 'a journaled request bag, not a record: no provenance field is in hand',
  },
  'src/deployment/cc-pending-requests.ts#holdsSecretReference#valueMentionsDynamicReference(properties)': {
    count: 1,
    why: 'a journaled request bag, not a record: no provenance field is in hand',
  },
  'src/deployment/deploy-engine/noecho.ts#noEchoAttributeNamesFor#holdsMaskLeaf(attributes[name])': { count: 1, why: BOTH },
  'src/deployment/deploy-engine/noecho.ts#isRestoredSecretRow#valueMentionsDynamicReference(record.properties)': {
    count: 1,
    why: 'a nested row a rollback put back and that names a reference keeps the outputs it held, as before; it never unmasks one',
  },
  'src/deployment/deploy-engine/noecho.ts#noEchoAttributeOverridesFor#holdsMaskLeaf(record.attributes?.[attribute])': {
    count: 1,
    why: BOTH,
  },
  'src/deployment/legacy-row-output-mask.ts#maskLegacyTaintedRowOutputs#holdsMaskLeaf(attributes[key])': { count: 1, why: INVERSE },
  'src/deployment/legacy-row-output-mask.ts#maskLegacyTaintedRowOutputs#mentionsDynamicReference(attributes[key] as string)': {
    count: 1,
    why: 'a recorded output keeps its text only if it is a reference that the parent handed to that nested stack; a secret in plain text beside a reference is still masked',
  },
  'src/deployment/masked-baseline-recapture.ts#isMaskedBaselineRecaptureCandidate#holdsMaskLeaf(properties)': {
    count: 1,
    why: 'the whole bag decides on the mask alone: a reference there is what makes the record a candidate, so `masked` for a reference would end the feature',
  },
  'src/deployment/nested-unsent-references.ts#holdsSentText#holdsMaskLeaf(stored)': {
    count: 1,
    why: 'a hit only runs the nested stack, whose own comparison then decides; nothing is printed or stored',
  },
  'src/deployment/earlier-comparison.ts#warnOfHiddenText#holdsMaskLeaf(stored)': {
    count: 1,
    why: 'needs the KIND: only a masked property hides which text was sent; a hit may add one warning that names the property',
  },
  'src/deployment/unsent-reference-heal.ts#laterEdit#mentionsMask((record.properties as Record<string, unknown> | undefined)?.[key])': {
    count: 1,
    why: 'a mask in the property only chooses the more careful sentence of a warning; no value is printed',
  },
  'src/deployment/secret-redaction/recorded-literals.ts#holdsReference#mentionsDynamicReference(node)': {
    count: 1,
    why: "go-to-k/cdkd#7353: the keep's two fast paths, over the record's `properties` and the redacted output: a miss only skips putting a literal back (the redacted bag is returned as is), so a wider `masked` would only skip fewer bags",
  },
  'src/deployment/secret-redaction/recorded-literals.ts#holdsRecordedLiteral#mentionsDynamicReference(cursor)': {
    count: 1,
    why: 'go-to-k/cdkd#7353: a hit at the exact `properties` position keeps the drift path MARKED secret-bearing, so a wider `masked` would only mark more paths, never fewer',
  },
  'src/deployment/masked-property-fingerprints/records.ts#movedMaskedProperties#holdsMaskLeaf((properties as Record<string, unknown>)[key])': {
    count: 1,
    why: BOTH,
  },
  'src/deployment/noecho-delete-reresolution.ts#maskedNoEchoCoordinates#holdsMaskLeaf(valueAtCoordinate(properties, coordinate))': {
    count: 1,
    why: BOTH,
  },
  'src/deployment/deploy-engine/noecho.ts#noEchoAttributeNamesFor#holdsMaskLeaf(value)': { count: 1, why: BOTH },
  'src/cli/commands/drift/revert-write-only.ts#revertWriteOnlyResendNames#holdsMaskLeaf(value)': {
    count: 1,
    why: 'the write-only resend list: a wider `masked` would drop from the revert a key the record holds in plaintext, which changes what is written',
  },
  'src/deployment/intrinsic-resolver/getatt-heal.ts#usableHealedAttribute#carriesSecretMask(value)': {
    count: 1,
    why: "a live read's attributes (the heal's outcome), not a record: no provenance field is in hand",
  },
  'src/deployment/masked-baseline-recapture.ts#isMaskedBaselineRecaptureCandidate#holdsMaskLeaf(withoutObservedMaskedLeaves(observed, record))': {
    count: 1,
    why: 'the observed baseline holding a mask the record does not name in `observedMaskedLeaves` (go-to-k/cdkd#7158) is what makes a recapture candidate',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#markedDefinitionOf#isMaskLeaf(declared)': {
    count: 1,
    why: 'a body stored as the mask shows no place, so they come from what was sent, or the definition is masked whole (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#maskRenderedDefinition#isMaskLeaf(properties[key])': {
    count: 1,
    why: 'a body stored as the mask is not readable, so the pass runs (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#definitionSecretBreaksOut#isMaskLeaf(properties[key])': {
    count: 1,
    why: 'a body stored as the mask resolves to nothing, so no value of it can end its text on a read (go-to-k/cdkd#9221): the baseline of such a record is masked already',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#renderedDefinitionSecretPaths#isMaskLeaf(substitutions)': {
    count: 1,
    why: 'a whole map stored as the mask names every placeholder (go-to-k/cdkd#9221); a wider `masked` names MORE paths',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#renderedDefinitionSecretPaths#isMaskLeaf(properties[key])': {
    count: 1,
    why: 'a body stored as the mask names no path, as the baseline holds the mask at each place (go-to-k/cdkd#9221), which `redactDriftChanges` reads itself',
  },
  'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#treesOfTexts#isMaskLeaf(properties[key])': {
    count: 1,
    why: 'a declared text held as the mask and read back as a tree (go-to-k/cdkd#9237); a wrong yes withholds more from the drift report',
  },
  'src/deployment/secret-redaction/secret-attribute-keys.ts#learn#mentionsMask(value)': {
    count: 1,
    why: 'an attribute value already holding the mask is no needle for a key (go-to-k/cdkd#7153); a wider `masked` would drop fewer keys',
  },
  'src/deployment/rollback-executor/names.ts#secretDerivedNamePairs#mentionsDynamicReference(value)': {
    count: 1,
    why: 'derives needle spellings from a usable recorded name: a wider `masked` would derive fewer needles and mask LESS',
  },
  'src/deployment/rollback-executor/names.ts#secretDerivedNamePairs#isMaskLeaf(value)': {
    count: 1,
    why: 'derives needle spellings from a usable recorded name: a wider `masked` would derive fewer needles and mask LESS',
  },
  'src/provisioning/providers/ec2/sg-rule-by-id.ts#redactedRuleDecidedById#redacted.some(isMaskLeaf)': {
    count: 1,
    why: 'asks WHICH marker the rule holds: a mask the record does not mark cannot be compared, a reference can; the record\'s own marks are read beside it',
  },
  'src/deployment/secret-redaction/redact-path/baseline-mask.ts#isUncertifiedBaselineMaskPosition#isMaskLeaf(cursor)': {
    count: 1,
    why: 'classifies a baseline position by WHICH marker it holds (a reference, not the mask); `recordedSecrecyOf` merges the two',
  },
  'src/deployment/secret-redaction/redact-path/baseline-mask.ts#isUncertifiedBaselineMaskPosition#holdsMaskLeaf(cursor)': {
    count: 1,
    why: 'classifies a baseline position by WHICH marker it holds (a reference, not the mask); `recordedSecrecyOf` merges the two',
  },
  'src/provisioning/providers/custom-resource/delete.ts#deleteImpl#holdsMaskLeaf(serviceToken)': {
    count: 1,
    why: 'a wider `masked` would SKIP the delete, leaving the resource in place, for a ServiceToken the record holds in plaintext; that needs its own decision',
  },
  'src/analyzer/diff-calculator/calculate-diff.ts#calculateDiff#holdsMaskLeaf(recordedProps[key])': { count: 1, why: BOTH },
  'src/deployment/deploy-engine/update/resolve-inputs.ts#resolveUpdateInputs#holdsMaskLeaf(recorded[key])': { count: 1, why: BOTH },
  'src/deployment/deploy-engine/noecho.ts#noEchoAttributeNamesFor#holdsMaskLeaf(attribute)': {
    count: 1,
    why: 'skips an attribute that already IS the mask when finding the attributes that echo a NoEcho value: a wider `masked` would find fewer and mask LESS',
  },
  'src/deployment/masked-baseline-recapture.ts#recaptureMaskedBaseline#mentionsDynamicReference(leaf)': {
    count: 1,
    why: 'collects the reference leaves a recapture may certify: it needs the marker KIND, which `recordedSecrecyOf` merges',
  },
  'src/deployment/orphan-adoption.ts#planOrphanAdoption#carriesSecretMask(value)': {
    count: 1,
    why: "an import read's attributes (masked by `maskUncertifiedModelValues`), not a record: no provenance field is in hand",
  },
  'src/provisioning/providers/custom-resource/delete.ts#deleteImpl#holdsMaskLeaf(payload)': {
    count: 1,
    why: 'a wider `masked` would SKIP the delete, leaving the resource in place, for a payload the record holds in plaintext; that needs its own decision',
  },
  'src/analyzer/orphan-rewriter/recorded-attributes.ts#secretIn#carriesSecretMask(value)': {
    count: 1,
    why: 'the helper sees only a recorded attribute value, not the record: a provenance answer needs the record threaded in, and would widen the refusal; that needs its own decision',
  },
  'src/cli/commands/scrub/noecho.ts#holdsMaskedAttribute#isMaskLeaf(attributes[attribute])': {
    count: 1,
    why: 'asks whether a producer attribute IS the mask, so that a reader of it is masked too: it needs the marker KIND',
  },
  'src/cli/commands/scrub/noecho.ts#persisted#holdsMaskLeaf(value)': {
    count: 1,
    why: 'asks whether a value IS a persisted marker (the mask or a whole reference token): it needs the marker KIND',
  },
  'src/cli/commands/scrub/noecho-stored.ts#persisted#holdsMaskLeaf(value)': {
    count: 1,
    why: 'asks whether a value IS a persisted marker (the mask or a whole reference token): it needs the marker KIND',
  },
  'src/deployment/deploy-engine/update/helpers.ts#walk#mentionsDynamicReference(node)': {
    count: 1,
    why: 'finds a reference MIXED with other text: it needs the marker KIND',
  },
  'src/deployment/masked-property-fingerprints/input-walk.ts#visit#mentionsDynamicReference(value)': {
    count: 1,
    why: 'finds a reference in a value: it needs the marker KIND',
  },
  'src/deployment/masked-property-fingerprints/records.ts#maskedPropertyFingerprintsFor#holdsMaskLeaf(recordedProperties[key])': {
    count: 1,
    why: 'WRITES the `maskedPropertyFingerprints` provenance from the keys the record holds as the mask: reading that provenance here would be circular',
  },
  'src/deployment/masked-property-fingerprints/records.ts#fingerprintsReadWithInputs#holdsMaskLeaf(recorded[key])': {
    count: 1,
    why: 'picks which freshly WRITTEN fingerprints need an input binding: reading that provenance here would be circular',
  },
  'src/analyzer/diff-calculator/redaction-masks.ts#unmovedMaskedTextKeys#holdsMaskLeaf(record.properties?.[key])': {
    count: 1,
    why: 'keeps member-by-member mask settling to keys holding the MASK, now that a key holding a reference has a fingerprint too: it needs the marker KIND',
  },
  'src/analyzer/diff-calculator/unread-pieces.ts#keepUnreadPieces#valueMentionsDynamicReference(record.properties[key])': {
    count: 1,
    why: 'asks whether the record holds a REFERENCE, which a comparison keeps whole when the template splits it: it needs the marker KIND, and it never unmasks or prints a value',
  },
  'src/deployment/deploy-engine/update/settle-split-pieces.ts#settleSplitPieces#holdsMaskLeaf(record.properties?.[key])': {
    count: 1,
    why: 'two masks prove nothing about each other, so a key holding the MASK never lowers a replacement: it needs the marker KIND',
  },
  'src/deployment/deploy-engine/update/settle-split-pieces.ts#settleSplitPieces#valueMentionsDynamicReference(record.properties?.[key])': {
    count: 1,
    why: 'asks whether the record holds a REFERENCE, which a comparison keeps whole when the template splits it: it needs the marker KIND, and it never unmasks or prints a value',
  },
  'src/deployment/nested-ssm-name-check.ts#holdsUnmarkedMask#mentionsMask(value)': { count: 1, why: BOTH },
  'src/deployment/rollback-executor/replay-secrets.ts#keepPersistedPlainLeaves#isMaskLeaf(redacted)': {
    count: 1,
    why: 'the rollback replay keeps a persisted plain leaf where the redaction did not mask it: a wider `masked` would drop leaves the replay sends back, which changes what is written',
  },
  'src/provisioning/providers/ssm-parameter/import.ts#importImpl#mentionsDynamicReference(declared)': {
    count: 1,
    why: "the import input's Value (the template's, or on the heal path the record's redacted properties): no provenance field arrives in the input",
  },
  "src/deployment/deploy-engine/owed-readers.ts#maskedReadersOf#holdsMaskLeaf(value)": {
    count: 1,
    why: "a hit marks a reader for sending when its producer moved; it never unmasks",
  },
  'src/deployment/deploy-engine/output-generations.ts#noteChildOutputs#holdsMaskLeaf(attributes[name])': {
    count: 1,
    why: 'a hit also counts the move for readers an earlier run missed, so more of them are sent; it never unmasks',
  },
  'src/analyzer/diff-calculator/unread-pieces.ts#isUnsourced#isMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit without a recorded source leaves the property to the comparison as a whole',
  },
  'src/deployment/intrinsic-resolver/hidden-reads.ts#openHiddenReads#holdsMaskLeaf(record.properties)': {
    count: 1,
    why: 'a hit treats the mask in a resolved text as hidden by cdkd',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#holdsHiddenValue#holdsMaskLeaf(record?.attributes)': {
    count: 1,
    why: 'a hit hides the text of an output from another stack unless its producer records it as its own',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#holdsHiddenValue#holdsMaskLeaf(record?.properties)': {
    count: 1,
    why: 'a hit hides the text of an output from another stack unless its producer records it as its own',
  },
  'src/deployment/deploy-engine/state-persist.ts#newlyHidden#holdsMaskLeaf(record.properties?.[key])': {
    count: 1,
    why: 'asks whether this save is the one that hides the value: a key already masked gets no new mark; it never unmasks',
  },
  'src/deployment/deploy-engine/state-persist.ts#newlyHidden#holdsMaskLeaf(stored.properties?.[key])': {
    count: 1,
    why: 'a hit marks a key that nothing can rebuild for the next deploy; it never unmasks',
  },
  'src/deployment/deploy-engine/state-persist.ts#redactStateForPersist#holdsMaskLeaf(kept.properties?.[key])': {
    count: 1,
    why: 'a hit keeps the mark of a create-only property left as AWS holds it; it never unmasks',
  },
  'src/deployment/deploy-engine/update/compare-record.ts#compareWithRecord#holdsMaskLeaf(asRecorded[key])': {
    count: 1,
    why: 'a miss names a key that is masked now and was recorded in the clear, whose fingerprint is then stamped; no value is written',
  },
  'src/deployment/deploy-engine/update/resolve-inputs.ts#clearCopyVerdict#holdsMaskLeaf(record.properties?.[key])': {
    count: 1,
    why: 'a hit compares the value with the clear copy an older cdkd left in an attribute; it decides what is sent and stores nothing',
  },
  'src/deployment/deploy-engine/update/resolve-inputs.ts#readsOtherSecret#isMaskLeaf(record.properties?.[key])': {
    count: 1,
    why: 'a hit compares the recorded secret versions, so a key at another version is sent; it never unmasks',
  },
  'src/deployment/respelled-reads.ts#healOnce#holdsMaskLeaf(stored)': {
    count: 1,
    why: 'a hit takes the spelling of a producer that shows a reference, only where the versions are proven equal; no value is written',
  },
  'src/deployment/respelled-reads.ts#hides#mentionsMask(value)': {
    count: 1,
    why: 'a hit counts the text as hidden: it is compared by what it is built from, and stays masked',
  },
  'src/deployment/rollback-executor/revert-write-marks.ts#holdsSecret#holdsMaskLeaf(value)': {
    count: 1,
    why: 'a hit marks more readers of a restored secret as unsettled; it never unmasks',
  },
  'src/deployment/rollback-executor/revert-write-marks.ts#holdsSecret#valueMentionsDynamicReference(value)': {
    count: 1,
    why: 'a hit marks more readers of a restored secret as unsettled; it never unmasks',
  },
  'src/deployment/rollback-executor/revert-write-marks.ts#reported#holdsMaskLeaf(record?.properties?.[key])': {
    count: 1,
    why: 'a hit turns an unsettled key that nothing rebuilds into a mark the next deploy reports; it never unmasks',
  },
  'src/deployment/deploy-engine/producer-moves.ts#textOf#mentionsMask(stored)': {
    count: 1,
    why: 'a hit leaves the output out of the comparison of two readable texts, so nothing is claimed about it; it never unmasks',
  },
  "src/deployment/deploy-engine/update/repeated-secret-repair.ts#stampRepairedKeys#holdsMaskLeaf(record.properties[key])": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit stamps the template's fingerprint for a key just proven equal; it never unmasks",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#carriesSecretMask(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the reader of a value read from AWS, or in the diff phase serves the stored form; it never unmasks",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#valueMentionsDynamicReference(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the reader of a value read from AWS, or in the diff phase serves the stored form; it never unmasks",
  },
  "src/deployment/secret-redaction/repeated-property.ts#withoutRepeatedSecrets#holdsMaskLeaf(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit keeps a value read from AWS out of the record, so the next deploy reads it again",
  },
  "src/deployment/secret-redaction/repeated-property.ts#withoutRepeatedSecrets#valueMentionsDynamicReference(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit keeps a value read from AWS out of the record, so the next deploy reads it again",
  },
  "src/deployment/secret-redaction/repeated-property.ts#withRepeatedPropertiesMasked#holdsMaskLeaf(stored.value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the attribute that repeats the property; it never unmasks",
  },
  'src/deployment/deploy-engine/masking/noecho-attributes.ts#maskedReadsOf#holdsMaskLeaf(read)': {
    count: 1,
    why: 'a hit names the resource a refusal tells the user to change; it never unmasks',
  },
  'src/deployment/deploy-engine/noecho-macs.ts#dropFailedUpdateMacs#holdsMaskLeaf(recorded)': {
    count: 2,
    why: 'a hit marks a key whose failed update may have reached AWS for sending; it never unmasks',
  },
  'src/deployment/deploy-engine/noecho-macs.ts#dropFailedUpdateMacs#valueMentionsDynamicReference(recorded)': {
    count: 1,
    why: 'a hit marks a key whose failed update may have reached AWS for sending; it never unmasks',
  },
  'src/deployment/rollback-executor/restored-producers.ts#hidden#holdsMaskLeaf(value)': {
    count: 1,
    why: 'a hit keeps the mark of a nested stack whose failed update may have left another secret; it never unmasks',
  },
  'src/deployment/rollback-executor/restored-producers.ts#hidden#valueMentionsDynamicReference(value)': {
    count: 1,
    why: 'a hit keeps the mark of a nested stack whose failed update may have left another secret; it never unmasks',
  },
  'src/deployment/deploy-engine/output-generations.ts#noteChildOutputs#holdsMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit leaves the output to the proof by generations; a miss needs the equal public value; it never unmasks',
  },
  'src/deployment/deploy-engine/output-generations.ts#noteChildOutputs#valueMentionsDynamicReference(recorded)': {
    count: 1,
    why: 'a hit leaves the output to the proof by generations; it never unmasks',
  },
  'src/deployment/deploy-engine/output-generations.ts#holdsMask#holdsMaskLeaf(record.attributes?.[name])': {
    count: 1,
    why: 'a hit keeps the output from being taken as unchanged; it never unmasks',
  },
  'src/deployment/deploy-engine/owed-readers.ts#withOwedReadsMarked#holdsMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit marks a reader for sending when its producer moved; it never unmasks',
  },
  'src/deployment/deploy-engine/owed-readers.ts#withOwedReadsMarked#valueMentionsDynamicReference(recorded)': {
    count: 1,
    why: 'a hit marks a reader for sending when its producer moved; it never unmasks',
  },
  'src/deployment/deploy-engine/update/unsent-credential-reads.ts#leavesUnresolvedReads#holdsMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit marks a property left unsent, so the next deploy sends or names it; it never unmasks',
  },
  'src/deployment/deploy-engine/update/unsent-credential-reads.ts#leavesUnresolvedReads#valueMentionsDynamicReference(recorded)': {
    count: 1,
    why: 'a hit marks a property left unsent, so the next deploy sends or names it; it never unmasks',
  },
  'src/deployment/deploy-engine/update/unsent-credential-reads.ts#readersBehind#holdsMaskLeaf(resources[reader]?.properties)': {
    count: 1,
    why: 'a hit names one more reader in a warning; it never unmasks',
  },
};

const recordFieldTextCache = new Map<string, { text: string; result: ReturnType<typeof recordFieldTextReadsIn> }>();
function cachedRecordFieldTextReads(
  file: string,
  text: string,
  deep: boolean,
  seeds: ReadonlyMap<string, ReadonlySet<number>> | undefined
): ReturnType<typeof recordFieldTextReadsIn> {
  const seedKey = JSON.stringify([...(seeds ?? new Map())].map(([name, indexes]) => [name, [...indexes].sort()]).sort());
  const key = `${deep ? 'deep' : 'shallow'}|${file}|${seedKey}`;
  const hit = recordFieldTextCache.get(key);
  if (hit !== undefined && hit.text === text) return hit.result;
  const program = parseOrThrow(file, text);
  const result = recordFieldTextReadsIn(file, text, deep, seeds, program);
  recordFieldTextCache.set(key, { text, result });
  if (seedKey === '[]') {
    const otherKey = `${deep ? 'shallow' : 'deep'}|${file}|${seedKey}`;
    const other = recordFieldTextCache.get(otherKey);
    if (other === undefined || other.text !== text) {
      try {
        recordFieldTextCache.set(otherKey, { text, result: recordFieldTextReadsIn(file, text, !deep, seeds, program) });
      } catch {
        // Deliberately left uncached when the scan throws.
      }
    }
  }
  return result;
}

function recordTextReads(extra: Record<string, string>, deep: boolean): string[] {
  const files = new Set([
    ...tsFiles(join(ROOT, 'src')).map((f) => relative(ROOT, f).split('\\').join('/')),
    ...Object.keys(extra),
  ]);
  const texts = new Map<string, string>();
  for (const file of files) if (file !== HELPER) texts.set(file, extra[file] ?? readFileSync(join(ROOT, file), 'utf8'));
  const seeds = new Map<string, Map<string, Set<number>>>();
  const results = new Map<string, string[]>();
  let pending = new Set(texts.keys());
  for (let round = 0; pending.size > 0; round++) {
    if (round === 32) throw new Error('the cross-module reach did not settle in 32 rounds');
    const next = new Set<string>();
    for (const file of pending) {
      const { hits, outgoing } = cachedRecordFieldTextReads(file, texts.get(file)!, deep, seeds.get(file));
      results.set(file, hits);
      for (const call of outgoing) {
        if (!texts.has(call.module)) continue;
        const byName = seeds.get(call.module) ?? new Map<string, Set<number>>();
        const indexes = byName.get(call.name) ?? new Set<number>();
        if (indexes.has(call.index)) continue;
        indexes.add(call.index);
        byName.set(call.name, indexes);
        seeds.set(call.module, byName);
        next.add(call.module);
      }
    }
    pending = next;
  }
  return [...results.values()].flat();
}

function countsOf(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function pinProblems(counts: ReadonlyMap<string, number>, pinned: Readonly<Record<string, { count: number }>>, label: string): string[] {
  const problems: string[] = [];
  for (const [key, n] of counts) {
    const pin = pinned[key];
    if (pin === undefined) problems.push(`${label}: ${key}`);
    else if (pin.count !== n) problems.push(`${key}: ${n} sites, pinned ${pin.count}`);
  }
  for (const key of Object.keys(pinned)) {
    if (!counts.has(key)) problems.push(`pinned ${label} matches nothing: ${key}`);
  }
  return problems;
}

function recordTextProblems(extra: Record<string, string> = {}): string[] {
  return pinProblems(countsOf(recordTextReads(extra, false)), READS_RECORD_TEXT, 'record text read');
}

function deepRecordTextProblems(extra: Record<string, string> = {}): string[] {
  const shallow = countsOf(recordTextReads(extra, false));
  const deep = countsOf(recordTextReads(extra, true));
  const only = new Map<string, number>();
  for (const [key, n] of deep) {
    const extraSites = n - (shallow.get(key) ?? 0);
    if (extraSites > 0) only.set(key, extraSites);
  }
  return pinProblems(only, READS_RECORD_TEXT_DEEP, 'deep record text read');
}

const handTestsCache = new Map<string, { text: string; result: readonly string[] }>();
function cachedHandTestsIn(file: string, text: string, names: ReadonlySet<string>): readonly string[] {
  const key = `${file}|${[...names].sort().join(',')}`;
  const hit = handTestsCache.get(key);
  if (hit !== undefined && hit.text === text) return hit.result;
  const result = handTestsIn(file, text, names);
  handTestsCache.set(key, { text, result });
  return result;
}

let cachedNames: Set<string> | undefined;
function violations(
  extra: Record<string, string> = {},
  extraModules?: Readonly<Record<string, string>>
): string[] {
  cachedNames ??= markerNames();
  const names = extraModules === undefined ? cachedNames : markerNames(extraModules);
  const found: string[] = [];
  const files = new Set([...groupFiles(), ...Object.keys(extra)]);
  for (const file of files) {
    found.push(...cachedHandTestsIn(file, extra[file] ?? readFileSync(join(ROOT, file), 'utf8'), names));
  }
  const counts = new Map<string, number>();
  for (const key of found) counts.set(key, (counts.get(key) ?? 0) + 1);
  const problems: string[] = [];
  for (const [key, n] of counts) {
    const exempt = NOT_A_READER[key];
    if (exempt === undefined) problems.push(`hand test: ${key}`);
    else if (exempt.count !== n) problems.push(`${key}: ${n} sites, exempted ${exempt.count}`);
  }
  for (const key of Object.keys(NOT_A_READER)) {
    if (!counts.has(key)) problems.push(`exemption matches nothing: ${key}`);
  }
  return problems;
}

// The first whole-tree scans take seconds on a loaded runner, past the default 5 s.
describe(
  'readers ask recorded-secrecy, never test a marker by hand (go-to-k/cdkd#7061)',
  { timeout: CONTENDED_CASE_TIMEOUT_MS },
  () => {
  it('no migrated group holds a hand test', () => {
    expect(groupFiles().length).toBeGreaterThanOrEqual(332);
    expect(violations()).toEqual([]);
  });

  it('no reader the deep reach sees tests a record bag by its text outside its pinned table (go-to-k/cdkd#7151)', () => {
    expect(Object.keys(READS_RECORD_TEXT_DEEP).length).toBeGreaterThanOrEqual(80);
    expect(deepRecordTextProblems()).toEqual([]);
    const untriaged = Object.entries(READS_RECORD_TEXT_DEEP).filter(([, entry]) => typeof entry.why !== 'string' || entry.why.trim() === '');
    expect(untriaged.map(([key]) => key)).toEqual([]);
  });

  it.each([
    ['a copy of a copy', 'export const d1 = (record: { attributes: Record<string, unknown> }) => { const a = record.attributes; const b = a; return holdsMaskLeaf(b.Arn); };', 'd1#holdsMaskLeaf(b.Arn)'],
    ['a member of a copy of a copy', 'export const d2 = (record: { properties: Record<string, unknown> }) => { const p = record.properties; const n = p.Nested as Record<string, unknown>; const leaf = n.Leaf; return isMaskLeaf(leaf); };', 'd2#isMaskLeaf(leaf)'],
    ['a chain of same-file helpers', 'function d3(x: Record<string, unknown>) { return mentionsMask(x.K); }\nfunction d4(bag: Record<string, unknown>) { return d3(bag); }\nexport const d5 = (record: { observedProperties: Record<string, unknown> }) => d4(record.observedProperties);', 'd3#mentionsMask(x.K)'],
    ['a helper fed a copy', 'function d6(x: Record<string, unknown>) { return isMaskLeaf(x.K); }\nexport const d7 = (record: { attributes: Record<string, unknown> }) => { const a = record.attributes; return d6(a); };', 'd6#isMaskLeaf(x.K)'],
  ])('probe: a new text check through %s fails the deep reach only', (_what, line, key) => {
    const file = 'src/zz-probe-record-text.ts';
    expect(recordTextProblems({ [file]: line })).toEqual([]);
    expect(deepRecordTextProblems({ [file]: line })).toEqual([`deep record text read: ${file}#${key}`]);
  });

  it('probe: a bag handed to a function another module exports fails the deep reach at that function', () => {
    const helper = 'src/zz-probe-deep-helper.ts';
    const caller = 'src/zz-probe-deep-caller.ts';
    const extra = {
      [helper]: 'export function deepCheck(input: Record<string, unknown>) { return holdsMaskLeaf(input.K); }',
      [caller]: "import { deepCheck } from './zz-probe-deep-helper.js';\nexport const caller = (record: { properties: Record<string, unknown> }) => deepCheck(record.properties);",
    };
    expect(recordTextProblems(extra)).toEqual([]);
    expect(deepRecordTextProblems(extra)).toEqual([`deep record text read: ${helper}#deepCheck#holdsMaskLeaf(input.K)`]);
    const unfed = { ...extra, [caller]: "import { deepCheck } from './zz-probe-deep-helper.js';\nexport const caller = (desired: Record<string, unknown>) => deepCheck(desired);" };
    expect(deepRecordTextProblems(unfed)).toEqual([]);
  });

  it('no reader tests a record bag by its text outside the pinned table', () => {
    expect(Object.keys(READS_RECORD_TEXT).length).toBeGreaterThanOrEqual(36);
    expect(recordTextProblems()).toEqual([]);
  });

  it.each([
    ['a member read', 'export const r1 = (record: { attributes: Record<string, unknown> }) => holdsMaskLeaf(record.attributes.Arn);', 'r1#holdsMaskLeaf(record.attributes.Arn)'],
    ['an optional element read', "export const r2 = (record: { properties?: Record<string, unknown> }) => isMaskLeaf(record.properties?.['UserData']);", "r2#isMaskLeaf(record.properties?.['UserData'])"],
    ['a local bag', "export const r3 = (properties: Record<string, unknown>) => mentionsDynamicReference(String(properties['K']));", "r3#mentionsDynamicReference(String(properties['K']))"],
    ['the observed baseline', 'export const r4 = (r: { observedProperties: unknown }) => carriesSecretMask(r.observedProperties);', 'r4#carriesSecretMask(r.observedProperties)'],
    ['a local copy of a record value', 'export const r5 = (record: { attributes: Record<string, unknown> }) => { const v = record.attributes.Arn; return holdsMaskLeaf(v); };', 'r5#holdsMaskLeaf(v)'],
    ['a computed bag access', "export const r6 = (record: Record<string, Record<string, unknown>>) => holdsMaskLeaf(record['attributes'].Arn);", "r6#holdsMaskLeaf(record['attributes'].Arn)"],
    ['a member of a copy', 'export const r8 = (record: { attributes: Record<string, unknown> }, k: string) => { const attrs = record.attributes; return holdsMaskLeaf(attrs[k]); };', 'r8#holdsMaskLeaf(attrs[k])'],
    ['a copy used in a callback', 'export const r9 = (record: { attributes: Record<string, unknown> }, ks: string[]) => { const v = record.attributes.Arn; return ks.some(() => holdsMaskLeaf(v)); };', 'r9#holdsMaskLeaf(v)'],
    ['a for-of entry', 'export function r10(record: { attributes: Record<string, unknown> }) { for (const [, value] of Object.entries(record.attributes)) if (holdsMaskLeaf(value)) return true; return false; }', 'r10#holdsMaskLeaf(value)'],
    ['a destructured value', 'export const r11 = (record: { attributes: Record<string, unknown> }) => { const { Arn } = record.attributes; return holdsMaskLeaf(Arn); };', 'r11#holdsMaskLeaf(Arn)'],
    ['a predicate as a callback', 'export const r12 = (record: { attributes: Record<string, unknown> }) => Object.values(record.attributes).some(holdsMaskLeaf);', 'r12#Object.values(record.attributes).some(holdsMaskLeaf)'],
    ['a bag handed to a same-file helper', "function r13(bag: Record<string, unknown>) { return holdsMaskLeaf(bag['UserData']); }\nexport const r14 = (record: { properties: Record<string, unknown> }) => r13(record.properties);", "r13#holdsMaskLeaf(bag['UserData'])"],
    ['a namespace call', "import * as sr from './deployment/secret-redaction/recorded-secrecy.js';\nexport const r7 = (record: { attributes: Record<string, unknown> }) => sr.holdsMaskLeaf(record.attributes.Arn);", 'r7#sr.holdsMaskLeaf(record.attributes.Arn)'],
  ])('probe: a new text check of %s fails', (_what, line, key) => {
    const file = 'src/zz-probe-record-text.ts';
    expect(recordTextProblems({ [file]: line })).toEqual([`record text read: ${file}#${key}`]);
  });

  it('probe: a text check of a value no record bag reaches, and a provenance answer, pass', () => {
    const file = 'src/zz-probe-record-text.ts';
    const line =
      'export const s1 = (desired: unknown) => holdsMaskLeaf(desired);\n' +
      "export const s3 = (record: { attributes: Record<string, unknown> }) => { const v = record.attributes.Arn; return [v].some((v: unknown) => holdsMaskLeaf(v)); };\n" +
      "export const s2 = (record: never) => recordedSecrecyOf(record, { field: 'attributes', key: 'K' });";
    expect(recordTextProblems({ [file]: line })).toEqual([]);
  });

  it('the marker names include the constants other modules bind', () => {
    cachedNames ??= markerNames();
    expect([...cachedNames]).toEqual(expect.arrayContaining(['SECRET_MASK']));
  });

  it('probe: a module-level alias or collection of a marker is a marker name, across modules', () => {
    // The importing module must be listed FIRST, so a single pass would miss its alias.
    const names = markerNames({
      'src/zz-probe-b.ts': "import { MASK_ALIAS } from './zz-probe-a.js';\nexport const ALIAS_OF_ALIAS = MASK_ALIAS;",
      'src/zz-probe-a.ts': 'export const MASK_ALIAS = SECRET_MASK;\nexport const UNSENT = new Set([MASK_ALIAS]);',
    });
    expect([...names]).toEqual(expect.arrayContaining(['MASK_ALIAS', 'UNSENT', 'ALIAS_OF_ALIAS']));
    expect(names.has('NOT_A_MARKER')).toBe(false);
  });

  const real = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
  const NAME = 'src/deployment/deploy-engine/replacement/name-change.ts';
  it.each([
    ['an equality with the constant', 'export const a = (v: unknown) => v === SECRET_MASK;'],
    ['an equality with the literal', "export const b = (v: unknown) => '***' !== v;"],
    ['an equality with a template literal', 'export const b2 = (v: unknown) => v === `***`;'],
    ['a substring search for the mask', 'export const c = (v: string) => v.includes(SECRET_MASK);'],
    ['a search for the reference opener', "export const d = (v: string) => v.startsWith('{{resolve:');"],
    ['a template-literal search', 'export const e = (v: string) => v.indexOf(`{{resolve:${"x"}`);'],
    ['a computed-key search', "export const e2 = (v: string) => v['includes']('{{resolve:');"],
    ['a replace of the mask', "export const e3 = (v: string) => v.replace('***', '');"],
    ['a regular expression', 'export const f = (v: string) => /\\{\\{resolve:/.test(v);'],
    ['a quantified regular expression', 'export const f2 = (v: string) => /\\*{3}/.test(v);'],
    ['a class regular expression', 'export const f3 = (v: string) => /[{][{]resolve/.test(v);'],
    ['a RegExp of the opener', "export const f4 = (v: string) => new RegExp('\\\\{\\\\{resolve').test(v);"],
    ['a second mask constant', "const MASK = '***';\nexport const g = MASK;"],
    ['a second opener constant', "const OPEN = `{{resolve:`;\nexport const g2 = OPEN;"],
    ['Object.is', 'export const h = (v: unknown) => Object.is(v, SECRET_MASK);'],
    ['a switch case', "export function h2(v: unknown) { switch (v) { case '***': return 1; } return 0; }"],
    ['an array literal search', "export const h3 = (v: string) => ['***'].includes(v);"],
    ['a Set literal search', 'export const h4 = (v: string) => new Set([SECRET_MASK]).has(v);'],
    ['a direct carriesSecretMask call', 'export const h5 = (v: unknown) => carriesSecretMask(v);'],
    ['a renamed carriesSecretMask import', "import { carriesSecretMask as hasMask } from '../../secret-redaction/mask-only.js';\nexport const h6 = (v: unknown) => hasMask(v);"],
    ['a namespace carriesSecretMask call', "import * as mo from '../../secret-redaction/mask-only.js';\nexport const h7 = (v: unknown) => mo.carriesSecretMask(v);"],
    ['a localeCompare with the mask', 'export const h8 = (v: string) => v.localeCompare(SECRET_MASK) === 0;'],
    ['a renamed import of the mask', "import { SECRET_MASK as M } from '../../secret-redaction/pairs.js';\nexport const j = (v: unknown) => v === M;"],
    ['a destructured alias', "import * as pairs from '../../secret-redaction/pairs.js';\nconst { SECRET_MASK: M2 } = pairs;\nexport const j2 = (v: unknown) => v === M2;"],
    ['a namespace member', "import * as sr from '../../secret-redaction/pairs.js';\nexport const j3 = (v: unknown) => v === sr.SECRET_MASK;"],
    ['a parenthesized mask', 'export const j4 = (v: unknown) => v === (SECRET_MASK);'],
    ['a cast mask', "export const j5 = (v: unknown) => v === ('***' as string);"],
    ['an interpolated mask', 'export const j6 = (v: unknown) => v === `${SECRET_MASK}`;'],
    ['a list constant of markers', "const MASKS = ['***'];\nexport const j7 = (v: string) => MASKS.includes(v);"],
    ['a regex naming a reference service', 'export const j8 = (v: string) => /\\{\\{resolve:ssm:/.test(v);'],
    ['a regex naming a quoted mask', 'export const j9 = (v: string) => /"\\*\\*\\*"/.test(v);'],
    ['a concatenated opener', "export const k = (v: string) => v.includes('{{' + 'resolve:');"],
    ['a concatenated mask', "export const k2 = (v: unknown) => v === '*' + '**';"],
    ['a joined opener', "export const k3 = (v: string) => v.startsWith(['{{', 'resolve:'].join(''));"],
    ['a joined mask in a computed-key search', "export const k4 = (v: string) => v['inc' + 'ludes'](['**', '*'].join(''));"],
    ['a concat() opener', "export const k5 = (v: string) => v.indexOf('{{'.concat('resolve:')) >= 0;"],
    ['an opener concatenated before a variable', "export const k6 = (v: string, s: string) => v.startsWith('{{' + 'resolve:' + s);"],
    ['a template of folded parts', "export const k7 = (v: string) => v.includes(`{{${'resolve'}:`);"],
    ['a second opener constant built by concatenation', "const OPEN2 = '{{' + 'resolve:';\nexport const k8 = (v: string) => v.includes(OPEN2);"],
    ['a second mask constant built by join', "const MASK2 = ['*', '*', '*'].join('');\nexport const k9 = (v: unknown) => v === MASK2;"],
    ['a mask prefix search', "export const m = (v: string) => v.startsWith('**');"],
    ['a mask prefix equality', "export const m2 = (v: string) => v.slice(0, 2) === '**';"],
    ['an opener prefix search', "export const m3 = (v: string) => v.indexOf('{{') >= 0;"],
    ['carriesSecretMask as a callback', 'export const n = (xs: unknown[]) => xs.some(carriesSecretMask);'],
    ['carriesSecretMask as a default parameter', 'export const n2 = (v: unknown, w: (x: unknown) => boolean = carriesSecretMask) => w(v);'],
    ['a local alias of the constant', 'export const n3 = (v: string) => { const m = SECRET_MASK; return v === m; };'],
    ['a marker in a ternary', "export const n4 = (v: string, b: boolean) => v === (b ? '***' : 'x');"],
    ['a marker behind ??', "export const n5 = (v: string, o?: string) => v.includes(o ?? '{{resolve:');"],
    ['a marker as the receiver', "export const n6 = (v: string) => '***'.localeCompare(v) === 0;"],
    ['a fragment before a variable', "export const n7 = (v: string, s: string) => v.startsWith('**' + s);"],
    ['a local fragment constant', "export const n8 = (v: string) => { const P = '{{'; return v.startsWith(P); };"],
    ['a repeated star', "export const n9 = (v: unknown) => v === '*'.repeat(3);"],
    ['a reference service text', "export const n10 = (v: string) => v.includes('resolve:secretsmanager:');"],
    ['a String.raw mask', 'export const n11 = (v: unknown) => v === String.raw`***`;'],
    ['a Set constant of the marker', 'const MARKERS = new Set([SECRET_MASK]);\nexport const n12 = (v: string) => MARKERS.has(v);'],
    ['a list constant of the marker', 'const MARKERS2 = [SECRET_MASK];\nexport const n13 = (v: string) => MARKERS2.includes(v);'],
    ['a Set constant of the literal', "const MARKERS3 = new Set(['***']);\nexport const n14 = (v: string) => MARKERS3.has(v);"],
    ['a default-parameter alias', 'export const n15 = (v: unknown, mask = SECRET_MASK) => v === mask;'],
    ['a mask prefix in a list', "export const m4 = (v: string) => ['**'].includes(v.slice(0, 2));"],
  ])('probe: %s fails', (_what, line) => {
    const problems = violations({ [NAME]: `${real(NAME)}\n${line}\n` });
    expect(problems.length).toBeGreaterThanOrEqual(1);
    for (const p of problems) {
      expect(p).toMatch(/^hand test: src\/deployment\/deploy-engine\/replacement\/name-change\.ts#/);
    }
  });

  // Each line's ONLY hand test must be the USE of a local binding, or the alias goes untested.
  it.each([
    ['a local alias behind ??', 'export const q1 = (v: string, o?: string) => { const m = o ?? SECRET_MASK; return v === m; };', 'q1#v === m'],
    ['a local alias behind ||', 'export const q2 = (v: string, o?: string) => { const m = o || SECRET_MASK; return v.includes(m); };', 'q2#v.includes(m)'],
    ['a default-parameter alias behind ??', 'export const q3 = (v: string, o?: string, m = o ?? SECRET_MASK) => v === m;', 'q3#v === m'],
    ['a local template alias', 'export const q4 = (v: string) => { const quoted = `"${SECRET_MASK}"`; return v.includes(quoted); };', 'q4#v.includes(quoted)'],
    ['a ternary of a marker on both branches', 'export const q8 = (v: string, c: boolean) => { const m = c ? SECRET_MASK : `"${SECRET_MASK}"`; return v.includes(m); };', 'q8#v.includes(m)'],
  ])('probe: %s fails at its use', (_what, line, key) => {
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([`hand test: ${NAME}#${key}`]);
  });

  it.each([
    ['a same-file comparator', 'function same(a: unknown, b: unknown) { return a === b; }\nexport const c1 = (v: unknown) => same(v, SECRET_MASK);', 'c1#same(v, SECRET_MASK)'],
    ['a same-file search helper', 'const within = (text: string, part: string) => text.includes(part);\nexport const c2 = (v: string) => within(v, SECRET_MASK);', 'c2#within(v, SECRET_MASK)'],
  ])('probe: a marker handed to %s fails at the call (go-to-k/cdkd#7151)', (_what, line, key) => {
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([`hand test: ${NAME}#${key}`]);
  });

  it('probe: a marker handed to a same-file function that does not compare it passes', () => {
    const line = 'function keep(a: unknown, b: unknown) { return [a, b]; }\nexport const c3 = (v: unknown) => keep(v, SECRET_MASK);';
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([]);
  });

  it('probe: a marker token inside other text is a second marker constant, and its use a hand test', () => {
    const line = "export const q5 = (v: string) => { const P = 'arn:***'; return v.endsWith(P); };";
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` }).sort()).toEqual(
      [`hand test: ${NAME}#q5#P = 'arn:***'`, `hand test: ${NAME}#q5#v.endsWith(P)`].sort()
    );
  });

  it('probe: a default parameter that MAY yield a marker is a value, not an alias', () => {
    const line = 'export const q6 = (v: string, c: boolean, s = c ? SECRET_MASK : v) => s === v;';
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([]);
  });

  it("probe: another module's template constant of a marker name fails", () => {
    const names = markerNames({
      'src/zz-probe-tpl-a.ts': "export const PROBE_OPEN = '{{resolve:';",
      'src/zz-probe-tpl-b.ts':
        "import { PROBE_OPEN } from './zz-probe-tpl-a.js';\n" +
        'export const PROBE_SSM_OPEN = `${PROBE_OPEN}ssm:`;\n' +
        'export const PROBE_PROSE = `${PROBE_OPEN} names a reference`;',
    });
    expect(names.has('PROBE_SSM_OPEN')).toBe(true);
    expect(names.has('PROBE_PROSE')).toBe(false);
    const problems = violations(
      { [NAME]: `${real(NAME)}\nexport const q7 = (v: string) => v.startsWith(PROBE_SSM_OPEN);\n` },
      {
        'src/zz-probe-tpl-a.ts': "export const PROBE_OPEN = '{{resolve:';",
        'src/zz-probe-tpl-b.ts': "import { PROBE_OPEN } from './zz-probe-tpl-a.js';\nexport const PROBE_SSM_OPEN = `${PROBE_OPEN}ssm:`;",
      }
    );
    expect(problems).toEqual([`hand test: ${NAME}#q7#v.startsWith(PROBE_SSM_OPEN)`]);
  });

  it('probe: a module whose text changed is read again, not answered from the memo', () => {
    const file = 'src/zz-probe-memo.ts';
    expect(markerNames({ [file]: "export const PROBE_MEMO = '{{resolve:';" }).has('PROBE_MEMO')).toBe(true);
    expect(markerNames({ [file]: "export const PROBE_MEMO = 'arn:';" }).has('PROBE_MEMO')).toBe(false);
    const NAME_TEXT = real(NAME);
    expect(violations({ [NAME]: `${NAME_TEXT}\nexport const memo1 = (v: unknown) => v === SECRET_MASK;\n` })).toEqual([
      `hand test: ${NAME}#memo1#v === SECRET_MASK`,
    ]);
    expect(violations({ [NAME]: NAME_TEXT })).toEqual([]);
    // `generatedMove` must match a local in the scanned file: the fence matches names without
    // scope.
    expect(violations({}, { 'src/zz-probe-memo.ts': "export const generatedMove = '***';" })).toContain(
      `hand test: ${NAME}#checkReplacementNameChange#change === generatedMove`
    );
  });

  it("probe: another module's opener constant fails", () => {
    const problems = violations(
      { [NAME]: `${real(NAME)}\nexport const e4 = (v: string) => v.includes(PROBE_OPENING);\n` },
      { 'src/zz-probe-open.ts': "export const PROBE_OPENING = '{{resolve:';" }
    );
    expect(problems).toEqual([`hand test: ${NAME}#e4#v.includes(PROBE_OPENING)`]);
  });

  it('probe: a prose constant naming a marker, and a ternary that may yield one, are no hand tests', () => {
    const line =
      "const NOTE = ' (scrub checks only values named through a {{resolve:...}} reference)';\n" +
      'export const p1 = (v: string) => v + NOTE;\n' +
      "export const p2 = (v: string, c: boolean) => { const s = c ? SECRET_MASK : v; return s === undefined || s === v; };";
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([]);
  });

  it('probe: a comment, an unrelated string or an unrelated pattern is no hand test', () => {
    const line =
      "// v === SECRET_MASK, v.includes('{{resolve:')\n" +
      "export const i = (v: string) => v.includes('arn:') && /./.test(v) && /\\*/.test(v);\n" +
      "export const i2 = (v: string, s: string) => v.startsWith('*') && v === ['a', 'b'].join('') && v.includes('arn:' + s) && v === '{' + s;";
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([]);
  });

  it('probe: a hand test in an object method is keyed by the method', () => {
    const line = 'export const o = { pick(v: unknown) { return v === SECRET_MASK; } };';
    expect(violations({ [NAME]: `${real(NAME)}\n${line}\n` })).toEqual([`hand test: ${NAME}#pick#v === SECRET_MASK`]);
  });

  it('probe: putting a migrated site back fails', () => {
    const text = real(NAME).replace(
      'if (desired === undefined) return undefined;',
      'if (desired === SECRET_MASK) return undefined;'
    );
    expect(text).not.toBe(real(NAME));
    expect(violations({ [NAME]: text })).toEqual([`hand test: ${NAME}#typeChangeNameQuestion#desired === SECRET_MASK`]);
  });

  it.each([
    [
      'src/cli/commands/diff-recursive/trust.ts',
      "!mentionsDynamicReferenceTo(text, 'ssm')",
      "!text.includes('{{resolve:ssm:')",
      "literalTrusted#text.includes('{{resolve:ssm:')",
    ],
    [
      'src/analyzer/cross-stack-preview.ts',
      'isMaskLeaf(stored[outputName])',
      'stored[outputName] === SECRET_MASK',
      'previewProducerValues#stored[outputName] === SECRET_MASK',
    ],
  ])('probe: putting a diff-rendering site back fails (%s)', (file, now, before, key) => {
    const text = real(file).replace(now, before);
    expect(text).not.toBe(real(file));
    expect(violations({ [file]: text })).toEqual([`hand test: ${file}#${key}`]);
  });

  it.each<[string, unknown, boolean]>([
    ['the mask', '***', true],
    ['an embedded mask', 'a-***', false],
    ['a list holding it', ['***'], false],
  ])('isMaskLeaf(%s)', (_what, value, expected) => {
    expect(isMaskLeaf(value)).toBe(expected);
  });

  it.each<[string, unknown, boolean]>([
    ['undefined', undefined, false],
    ['null', null, false],
    ['an embedded mask', 'a-***', true],
    ['a string with a quote', 'a"***', true],
    ['a nested leaf', { a: ['x', '***'] }, true],
    ['a key named like it', { '***': 1 }, true],
    ['plain', { a: 'b' }, false],
  ])('mentionsMask(%s)', (_what, value, expected) => {
    expect(mentionsMask(value)).toBe(expected);
    expect(mentionsMask(value)).toBe((JSON.stringify(value) ?? '').includes('***'));
    if (typeof value === 'string') expect(mentionsMask(value)).toBe(value.includes('***'));
  });

  it.each<[unknown, boolean]>([
    ['x{{resolve:ssm:/p}}', true],
    [{ a: '{{resolve:secretsmanager:s}}' }, true],
    ['{{ resolve', false],
    [undefined, false],
  ])('valueMentionsDynamicReference(%j)', (value, expected) => {
    expect(valueMentionsDynamicReference(value)).toBe(expected);
    if (typeof value === 'string') expect(mentionsDynamicReference(value)).toBe(expected);
  });

  it.each(['', 'none', '{{resolve:ssm:/a}}', 'a{{resolve:secretsmanager:s}}b{{resolve:ssm:/c}}', '{{resolve:{{resolve:'])(
    'dynamicReferenceOpeners(%j) visits each opener, as the hand loop did',
    (text) => {
      const before: Array<{ at: number; rest: string }> = [];
      const OPEN = ['{{', 'resolve:'].join('');
      let at = text.indexOf(OPEN);
      while (at >= 0) {
        before.push({ at, rest: text.slice(at + OPEN.length) });
        at = text.indexOf(OPEN, at + OPEN.length);
      }
      expect(dynamicReferenceOpeners(text)).toEqual(before);
    }
  );

  it.each([
    '{{resolve:secretsmanager:s}}',
    '{{resolve:secretsmanager:arn:aws:secretsmanager:r:1:secret:s:SecretString:k::}}',
    '{{resolve:secretsmanager:}}',
    '{{resolve:ssm:/p}}',
    'x{{resolve:secretsmanager:s}}',
    '{{resolve:secretsmanager:s}}x',
    '{{resolve:secretsmanager:s',
  ])('dynamicReferenceBody(%j, secretsmanager) is the hand slice it replaced', (token) => {
    const prefix = ['{{', 'resolve:secretsmanager:'].join('');
    const before = !token.startsWith(prefix) || !token.endsWith('}}') ? undefined : token.slice(prefix.length, -2);
    expect(dynamicReferenceBody(token, 'secretsmanager')).toBe(before);
  });

  const OPENER = ['{{', 'resolve:'].join('');
  it.each([
    '',
    'plain',
    '{{resolve:ssm:/a}}',
    '{{resolve:ssm-secure:/a}}',
    'x{{resolve:secretsmanager:s}}y{{resolve:ssm:/b}}',
    '{{resolve:{{resolve:ssm:/c}}',
    '{{resolve:ssm',
  ])('the service-scoped opener predicates are the hand tests they replaced (%j)', (text) => {
    for (const service of ['secretsmanager', 'ssm', 'ssm-secure']) {
      const opening = `${OPENER}${service}:`;
      expect(mentionsDynamicReferenceTo(text, service)).toBe(text.includes(opening));
      expect(opensDynamicReferenceTo(text, service)).toBe(text.startsWith(opening));
      expect(countDynamicReferenceOpenings(text, service)).toBe(text.split(opening).length - 1);
    }
    let count = 0;
    for (let from = 0; ; ) {
      const at = text.indexOf(OPENER, from);
      if (at === -1) break;
      count++;
      from = at + OPENER.length;
    }
    expect(countDynamicReferenceOpenings(text)).toBe(count);
  });

  it.each(['', '*', '**', '***', '****', '***a', ' ***', '*+*'])('isMaskRun(%j)', (text) => {
    expect(isMaskRun(text)).toBe(/^\*{3,}$/.test(text));
  });

  it.each<[unknown, string | undefined]>([
    ['my-name', 'my-name'],
    ['', undefined],
    ['***', undefined],
    ['a-***', 'a-***'],
    ['{{resolve:secretsmanager:s}}', undefined],
    ['pre-{{resolve:ssm:/n}}', undefined],
    [undefined, undefined],
    [7, undefined],
  ])('usableRecordedName(%j)', (value, expected) => {
    expect(usableRecordedName(value)).toBe(expected);
    const before =
      typeof value !== 'string' || value === '' || value === '***' || value.includes('{{resolve:')
        ? undefined
        : value;
    expect(usableRecordedName(value)).toBe(before);
  });
});
