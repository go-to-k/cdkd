/**
 * Fails provider messages that stringify unmasked values: mask leaves BEFORE JSON.stringify, as
 * escaping and short secrets defeat message-level masking.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';

import { companionFiles } from './provider-companion-files.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const PROVIDERS_ROOT_REL = join('src', 'provisioning', 'providers');
const DEFAULT_PROVIDERS_DIR = join(REPO_ROOT, PROVIDERS_ROOT_REL);

/** composite-id.ts has no site today; it stays listed so that adding one is checked. */
const EXTRA_FILES: readonly string[] = ['composite-id.ts'];

const CLOUD_CONTROL_FILE = 'cloud-control-provider.ts';
const CLOUD_CONTROL_DIR = 'cloud-control';

const MASK_WALK_FN = 'maskDeep';
const MASKER_DEFAULT_FN = 'maskerOrIdentity';
const MASK_MODULE_BASENAME = 'masked-retry-logger.js';
const MASK_MODULE_PATH = join('src', 'provisioning', MASK_MODULE_BASENAME);
const MASKER_TYPE_NAMES: ReadonlySet<string> = new Set(['SecretMasker', 'MaskerFn']);
const MASKER_CONTEXT_PROPERTY = 'maskSecrets';

/**
 * `map` is deliberately absent: it replaces elements, so its callback must be judged, not its
 * receiver.
 */
const MASK_PRESERVING_METHODS: ReadonlySet<string> = new Set([
  'concat',
  'filter',
  'flat',
  'join',
  'reverse',
  'slice',
  'sort',
  'toReversed',
  'toSorted',
]);

export interface Exemption {
  readonly file: string;
  readonly expression: string;
  readonly count: number;
  readonly reason: string;
}

const EXEMPT: readonly Exemption[] = [
  {
    file: 'src/provisioning/providers/s3-bucket-policy-provider.ts',
    expression: 'bucket',
    count: 1,
    reason:
      'import path: `resolvePhysicalId` reads an UNRESOLVED template and `ImportInput` carries ' +
      'no masker by the SecretMaskingContext contract, so no dynamic reference has been ' +
      'resolved to plaintext here',
  },
  {
    file: 'src/provisioning/providers/sns-topic-policy-provider.ts',
    expression: 'topics',
    count: 1,
    reason:
      'import path: `resolvePhysicalId` reads an UNRESOLVED template and `ImportInput` carries ' +
      'no masker by the SecretMaskingContext contract',
  },
  {
    file: 'src/provisioning/providers/sqs-queue-policy-provider.ts',
    expression: 'queues[0]',
    count: 1,
    reason:
      'import path: `resolvePhysicalId` reads an UNRESOLVED template and `ImportInput` carries ' +
      'no masker by the SecretMaskingContext contract',
  },
  {
    file: 'src/provisioning/providers/custom-resource/lambda-payload.ts',
    expression: 'parsed',
    count: 1,
    reason:
      'delete path with no caller masker: `DeleteContext` stays optional, so a direct caller can ' +
      'pass no `maskSecrets` (every cdkd delete site passes one since issue #2007) — see ' +
      'deletePathMasker; every arm with a masker IS masked',
  },
];

const MIN_FILES_SCANNED = 60;
const MIN_SITES = 30;
/** Do not raise: it would fire before MIN_SITES on a healthy tree and report the wrong cause. */
const MIN_MASKED_SITES = 20;
const MIN_FILES_WITH_SITES = 12;
const MIN_CLOUD_CONTROL_FILES = 2;
const MIN_CLOUD_CONTROL_SITES = 1;
const MIN_MASKER_NAMES = 35;

const MAX_CONCAT_SITES = 0;

const MAX_BARE_SINK_SITES = 0;

const MAX_FIXPOINT_ROUNDS = 10;

const MESSAGE_SINK_LEVELS: ReadonlySet<string> = new Set([
  'debug',
  'error',
  'info',
  'log',
  'trace',
  'warn',
]);

const MESSAGE_SINK_RECEIVERS: ReadonlySet<string> = new Set([
  'console',
  'getLogger',
  'log',
  'logger',
  'maskedRetryLogger',
  'options',
  'opts',
]);

const MESSAGE_SINK_FACTORIES: ReadonlySet<string> = new Set([
  'unknownParentError',
  'aclEntryFieldError',
  'attachmentsTimeout',
  'foreignHolderRefusal',
  'clusterSettleFailure',
  'scalingPolicyFailure',
  'busHasRulesError',
  'groupRefusalError',
  'zoneSwitchRefusalError',
  'revertReplacementRefusal',
  'vpcEndpointRefusal',
  'meteringPolicyRefusal',
  'settingsRefusal',
  'deadPrincipalError',
  'detectorRefusal',
  'handleError',
  'wrapError',
  'wrapUpdateError',
]);

const MIN_SELF_PROBES = 40;

export type SiteVerdict = 'masked' | 'raw' | 'exempt';

export interface StringifySite {
  readonly file: string;
  readonly line: number;
  readonly expression: string;
  readonly verdict: SiteVerdict;
  readonly reason?: string;
}

export interface MaskReport {
  readonly filesScanned: number;
  readonly cloudControlFiles: number;
  readonly cloudControlSites: number;
  readonly filesWithSites: number;
  readonly sites: number;
  readonly masked: number;
  readonly raw: number;
  readonly exempt: number;
  readonly maskerNames: number;
  readonly concatSites: number;
  readonly bareSinkSites: number;
  readonly bareSinkFiles: readonly string[];
  readonly fixpointTruncations: number;
  readonly truncatedFiles: readonly string[];
  readonly siteList: readonly StringifySite[];
}

class ScanFailure extends Error {}

/** The key includes the name because import resolution reads `source.fileName`. */
const parsedByNameAndText = new Map<string, ts.SourceFile>();

function parseSource(fileName: string, text: string): ts.SourceFile {
  const key = `${fileName}\0${text}`;
  const cached = parsedByNameAndText.get(key);
  if (cached) return cached;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const detail = first ? ts.flattenDiagnosticMessageText(first.messageText, ' ') : 'unknown';
    throw new ScanFailure(`${fileName} failed to parse (${diagnostics.length} errors): ${detail}`);
  }
  parsedByNameAndText.set(key, source);
  return source;
}

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else return current;
  }
}

/**
 * Resolved, not suffix-matched; under src/ the path must be exact, while probe sources outside
 * src/ can match only by basename.
 */
function resolvesToMaskModule(fromFile: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const resolved = normalize(join(dirname(fromFile), specifier));
  const segments = resolved.split(/[\\/]/);
  if (segments[segments.length - 1] !== MASK_MODULE_BASENAME) return false;
  if (segments[0] === 'src') return resolved === MASK_MODULE_PATH;
  return true;
}

function importedLocalNames(source: ts.SourceFile, exported: string): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    if (!resolvesToMaskModule(source.fileName, specifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const original = element.propertyName?.text ?? element.name.text;
      if (original === exported) names.add(element.name.text);
    }
  }
  return names;
}

function isMaskerType(node: ts.TypeNode | undefined): boolean {
  if (node === undefined) return false;
  if (ts.isUnionTypeNode(node)) return node.types.some((t) => isMaskerType(t));
  if (ts.isParenthesizedTypeNode(node)) return isMaskerType(node.type);
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    return MASKER_TYPE_NAMES.has(node.typeName.text);
  }
  return false;
}

function readsContextMasker(node: ts.Expression | undefined): boolean {
  if (node === undefined) return false;
  const inner = unwrap(node);
  if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name)) {
    return inner.name.text === MASKER_CONTEXT_PROPERTY;
  }
  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return readsContextMasker(inner.left);
  }
  return false;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) return callee.name.text;
  return undefined;
}

interface FunctionLike {
  readonly node: ts.SignatureDeclaration;
  readonly parameters: readonly string[];
  readonly exported: boolean;
}

function isExportedDeclaration(node: ts.Node): boolean {
  const modifiers = (node as unknown as { modifiers?: readonly ts.ModifierLike[] }).modifiers ?? [];
  if (modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isVariableStatement(current)) {
      return (current.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    }
    if (ts.isSourceFile(current)) return false;
    current = current.parent;
  }
  return false;
}

function collectFunctions(source: ts.SourceFile): Map<string, FunctionLike[]> {
  const functions = new Map<string, FunctionLike[]>();

  const record = (name: string, node: ts.SignatureDeclaration, exported: boolean): void => {
    const parameters = node.parameters.map((parameter) =>
      ts.isIdentifier(parameter.name) ? parameter.name.text : ''
    );
    const existing = functions.get(name) ?? [];
    existing.push({ node, parameters, exported });
    functions.set(name, existing);
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
      if (ts.isIdentifier(node.name)) record(node.name.text, node, isExportedDeclaration(node));
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrap(node.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        record(node.name.text, initializer, isExportedDeclaration(node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return functions;
}

function returnedExpressions(fn: ts.SignatureDeclaration): ts.Expression[] {
  const body = (fn as unknown as { body?: ts.Node }).body;
  if (body === undefined) return [];
  if (!ts.isBlock(body)) return [body as ts.Expression];
  const out: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (node !== body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

export interface MaskerSet {
  readonly names: ReadonlySet<string>;
  readonly scoped: ReadonlyMap<ts.Node, ReadonlySet<string>>;
  readonly identities: ReadonlySet<string>;
  readonly scopedIdentities: ReadonlyMap<ts.Node, ReadonlySet<string>>;
  readonly defaulters: ReadonlySet<string>;
  readonly fixpointTruncated: boolean;
}

export interface IdentityInfo {
  readonly identities: ReadonlySet<string>;
  readonly defaulters: ReadonlySet<string>;
}

function isIdentityFunction(node: ts.Node): boolean {
  const inner = ts.isFunctionDeclaration(node) ? node : unwrap(node);
  if (
    !ts.isArrowFunction(inner) &&
    !ts.isFunctionExpression(inner) &&
    !(ts.isFunctionDeclaration(inner) && inner.body !== undefined)
  ) {
    return false;
  }
  const parameter = inner.parameters[0];
  if (parameter === undefined || !ts.isIdentifier(parameter.name)) return false;
  const first = parameter.name.text;
  const returns = returnedExpressions(inner);
  if (returns.length === 0) return false;
  return returns.every((expression) => {
    const returned = unwrap(expression);
    return ts.isIdentifier(returned) && returned.text === first;
  });
}

function isIdentityMaskerInitializer(
  node: ts.Expression | undefined,
  info: IdentityInfo,
  depth = 0
): boolean {
  if (node === undefined || depth > 8) return false;
  const { identities, defaulters } = info;
  const inner = unwrap(node);
  if (isIdentityFunction(inner)) return true;

  if (ts.isIdentifier(inner)) {
    if (identities.has(inner.text)) return true;
    const initializer = nearestInitializer(inner, inner.text);
    return initializer ? isIdentityMaskerInitializer(initializer, info, depth + 1) : false;
  }

  if (ts.isCallExpression(inner)) {
    const callee = calleeName(inner);
    if (callee === undefined || !defaulters.has(callee)) return false;
    const argument = inner.arguments[0];
    if (argument === undefined) return true;
    const unwrapped = unwrap(argument);
    if (ts.isIdentifier(unwrapped) && unwrapped.text === 'undefined') return true;
    if (unwrapped.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isVoidExpression(unwrapped)) return true;
    return isIdentityFunction(unwrapped);
  }

  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return (
      isIdentityMaskerInitializer(inner.left, info, depth + 1) &&
      isIdentityMaskerInitializer(inner.right, info, depth + 1)
    );
  }
  if (ts.isConditionalExpression(inner)) {
    return (
      isIdentityMaskerInitializer(inner.whenTrue, info, depth + 1) &&
      isIdentityMaskerInitializer(inner.whenFalse, info, depth + 1)
    );
  }
  return false;
}

function maskerRoots(source: ts.SourceFile): {
  names: Set<string>;
  identities: Set<string>;
  scopedIdentities: Map<ts.Node, Set<string>>;
  defaulters: Set<string>;
} {
  const names = new Set<string>([...importedLocalNames(source, MASK_WALK_FN)]);
  const defaulters = importedLocalNames(source, MASKER_DEFAULT_FN);
  const identities = new Set<string>();
  const refused: { owner: ts.Node | undefined; name: string }[] = [];
  const refusedAt = (node: ts.Node): Set<string> => {
    const out = new Set<string>();
    for (const record of refused) {
      if (record.owner === undefined || containsNode(record.owner, node)) out.add(record.name);
    }
    return out;
  };
  const isIdentityBinding = (
    declaration: ts.Node,
    initializer: ts.Expression | undefined
  ): boolean =>
    isIdentityMaskerInitializer(initializer, { identities: refusedAt(declaration), defaulters });

  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && isMaskerType(node.type)) {
      // Never refuse a parameter for its identity default (the contract's own); call sites decide
      // what it receives.
      names.add(node.name.text);
    } else if (ts.isPropertySignature(node) && ts.isIdentifier(node.name) && isMaskerType(node.type)) {
      names.add(node.name.text);
    } else if (
      ts.isPropertyDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isMaskerType(node.type)
    ) {
      if (!isIdentityBinding(node, node.initializer)) names.add(node.name.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const bindingName = node.name.text;
      if (isIdentityBinding(node, node.initializer)) {
        const owner = enclosingFunction(node);
        if (!refused.some((record) => record.owner === owner && record.name === bindingName)) {
          refused.push({ owner, name: bindingName });
        }
      } else if (isMaskerType(node.type)) {
        names.add(node.name.text);
      } else if (node.initializer) {
        const init = unwrap(node.initializer);
        const callee = ts.isCallExpression(init) ? calleeName(init) : undefined;
        if (callee !== undefined && defaulters.has(callee)) names.add(node.name.text);
        else if (readsContextMasker(node.initializer)) names.add(node.name.text);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined && isIdentityFunction(node)) {
      const bindingName = node.name.text;
      const owner = enclosingFunction(node);
      if (!refused.some((record) => record.owner === owner && record.name === bindingName)) {
        refused.push({ owner, name: bindingName });
      }
    } else if (
      ts.isBindingElement(node) &&
      ts.isIdentifier(node.name) &&
      (node.propertyName === undefined || !ts.isIdentifier(node.propertyName)
        ? node.name.text === MASKER_CONTEXT_PROPERTY
        : node.propertyName.text === MASKER_CONTEXT_PROPERTY)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  // Two passes: an identity binding may be declared below its use.
  visit(source);
  visit(source);
  const scopedIdentities = new Map<ts.Node, Set<string>>();
  for (const record of refused) {
    if (record.owner === undefined) {
      identities.add(record.name);
      continue;
    }
    const set = scopedIdentities.get(record.owner) ?? new Set<string>();
    set.add(record.name);
    scopedIdentities.set(record.owner, set);
  }
  for (const identity of identities) names.delete(identity);
  return { names, identities, scopedIdentities, defaulters };
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current)) return current;
    current = current.parent;
  }
  return undefined;
}

function wrapsFirstParameter(
  fn: ts.SignatureDeclaration,
  names: ReadonlySet<string>,
  identity: IdentityInfo
): boolean {
  const parameter = fn.parameters[0];
  if (parameter === undefined || !ts.isIdentifier(parameter.name)) return false;
  const first = parameter.name.text;
  const returns = returnedExpressions(fn);
  if (returns.length === 0) return false;
  return returns.every((expression) => {
    const inner = unwrap(expression);
    if (!ts.isCallExpression(inner)) return false;
    const callee = calleeName(inner);
    if (callee === undefined || !names.has(callee)) return false;
    const argument = inner.arguments[0];
    if (argument === undefined) return false;
    const unwrapped = unwrap(argument);
    if (!ts.isIdentifier(unwrapped) || unwrapped.text !== first) return false;
    return inner.arguments
      .slice(1)
      .every(
        (extra, offset) =>
          isMaskerArgument(extra, names, identity) ||
          (offset > 0 && isConstant(unwrap(extra)))
      );
  });
}

export function buildMaskerSet(
  source: ts.SourceFile,
  importedMaskers: ReadonlySet<string> = new Set()
): MaskerSet {
  const { names, identities, scopedIdentities, defaulters } = maskerRoots(source);
  for (const name of importedMaskers) if (!identities.has(name)) names.add(name);
  const functions = collectFunctions(source);
  const scoped = new Map<ts.Node, Set<string>>();

  const refusedAt = (node: ts.Node): Set<string> => {
    const out = new Set(identities);
    for (const [owner, extra] of scopedIdentities) {
      if (containsNode(owner, node)) for (const name of extra) out.add(name);
    }
    return out;
  };
  const namesAt = (node: ts.Node): Set<string> => {
    const out = new Set(names);
    for (const [owner, extra] of scoped) {
      if (containsNode(owner, node)) for (const name of extra) out.add(name);
    }
    for (const name of refusedAt(node)) out.delete(name);
    return out;
  };

  const isMaskerExpression = (node: ts.Expression): boolean => {
    const inner = unwrap(node);
    const visible = namesAt(inner);
    if (ts.isIdentifier(inner)) return visible.has(inner.text);
    if (ts.isPropertyAccessExpression(inner)) {
      return isMaskerPropertyAccess(inner, visible);
    }
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
      return wrapsFirstParameter(inner, visible, {
        identities: refusedAt(inner),
        defaulters,
      });
    }
    return false;
  };

  let fixpointTruncated = true;
  for (let round = 0; round < MAX_FIXPOINT_ROUNDS; round += 1) {
    let changed = false;

    // Record at the wrapper's lexical scope: file-wide would credit a same-named wrapper in a
    // sibling method.
    for (const [name, candidates] of functions) {
      if (names.has(name)) continue;
      for (const candidate of candidates) {
        const owner = enclosingFunction(candidate.node);
        const extra = owner === undefined ? undefined : (scoped.get(owner) ?? new Set<string>());
        if (extra?.has(name)) continue;
        if (
          !wrapsFirstParameter(candidate.node, namesAt(candidate.node), {
            identities: refusedAt(candidate.node),
            defaulters,
          })
        ) {
          continue;
        }
        if (owner === undefined || extra === undefined) names.add(name);
        else {
          extra.add(name);
          scoped.set(owner, extra);
        }
        changed = true;
      }
    }

    const received = new Map<ts.Node, Map<number, { masked: number; total: number }>>();
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = calleeName(node);
        for (const candidate of callee ? (functions.get(callee) ?? []) : []) {
          const perIndex = received.get(candidate.node) ?? new Map();
          received.set(candidate.node, perIndex);
          for (let index = 0; index < candidate.parameters.length; index += 1) {
            const tally = perIndex.get(index) ?? { masked: 0, total: 0 };
            const argument = node.arguments[index];
            tally.total += 1;
            if (argument !== undefined && isMaskerExpression(argument)) tally.masked += 1;
            perIndex.set(index, tally);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    for (const candidates of functions.values()) {
      for (const candidate of candidates) {
        if (candidate.exported) continue;
        const perIndex = received.get(candidate.node);
        if (perIndex === undefined) continue;
        for (const [index, tally] of perIndex) {
          if (tally.total === 0 || tally.masked !== tally.total) continue;
          const parameter = candidate.parameters[index];
          if (parameter === undefined || parameter === '') continue;
          const extra = scoped.get(candidate.node) ?? new Set<string>();
          if (extra.has(parameter)) continue;
          extra.add(parameter);
          scoped.set(candidate.node, extra);
          changed = true;
        }
      }
    }

    if (!changed) {
      fixpointTruncated = false;
      break;
    }
  }

  return { names, scoped, identities, scopedIdentities, defaulters, fixpointTruncated };
}

function containsNode(container: ts.Node, node: ts.Node): boolean {
  let current: ts.Node | undefined = node;
  while (current) {
    if (current === container) return true;
    current = current.parent;
  }
  return false;
}

export function identitiesAt(node: ts.Node, set: MaskerSet): Set<string> {
  const out = new Set(set.identities);
  for (const [owner, extra] of set.scopedIdentities) {
    if (containsNode(owner, node)) for (const name of extra) out.add(name);
  }
  return out;
}

/**
 * Must subtract identities: `names` is file-wide, so a sibling's real `mask` would otherwise
 * credit a refused one.
 */
function maskersAt(node: ts.Node, set: MaskerSet): Set<string> {
  const names = new Set(set.names);
  for (const [owner, extra] of set.scoped) {
    if (containsNode(owner, node)) for (const name of extra) names.add(name);
  }
  for (const name of identitiesAt(node, set)) names.delete(name);
  return names;
}

function nearestInitializer(use: ts.Node, name: string): ts.Expression | undefined {
  let current: ts.Node | undefined = use;
  while (current) {
    const statements = (current as unknown as { statements?: ts.NodeArray<ts.Statement> })
      .statements;
    if (statements) {
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name &&
            declaration.initializer
          ) {
            return declaration.initializer;
          }
        }
      }
    }
    current = current.parent;
  }
  return undefined;
}

function isConstant(node: ts.Node): boolean {
  return (
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && node.text === 'undefined')
  );
}

function isMaskerReceiver(node: ts.Expression): boolean {
  const inner = unwrap(node);
  if (inner.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(inner)) return isMaskerReceiver(inner.expression);
  return false;
}

/**
 * `maskSecrets` is trusted on any receiver; derived names only on `this` chains, since a name
 * collision is not a declaration.
 */
function isMaskerPropertyAccess(
  node: ts.PropertyAccessExpression,
  maskers: ReadonlySet<string>
): boolean {
  if (!ts.isIdentifier(node.name)) return false;
  if (node.name.text === MASKER_CONTEXT_PROPERTY) return true;
  return maskers.has(node.name.text) && isMaskerReceiver(node.expression);
}

// Keep this an allow-list: the ways to write a no-op masker are unbounded, so refusing known
// identity spellings never closes.
function isMaskerArgument(
  node: ts.Expression,
  maskers: ReadonlySet<string>,
  identity: IdentityInfo,
  depth = 0
): boolean {
  if (depth > 8) return false;
  const inner = unwrap(node);

  if (ts.isIdentifier(inner)) {
    if (identity.identities.has(inner.text)) return false;
    if (maskers.has(inner.text)) return true;
    const initializer = nearestInitializer(inner, inner.text);
    return initializer ? isMaskerArgument(initializer, maskers, identity, depth + 1) : false;
  }

  if (ts.isPropertyAccessExpression(inner)) {
    return isMaskerPropertyAccess(inner, maskers);
  }

  if (ts.isCallExpression(inner)) {
    const callee = calleeName(inner);
    if (callee === undefined || !identity.defaulters.has(callee)) return false;
    return !isIdentityMaskerInitializer(inner, identity);
  }

  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
    return wrapsFirstParameter(inner, maskers, identity);
  }

  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return isMaskerArgument(inner.left, maskers, identity, depth + 1);
  }

  if (ts.isConditionalExpression(inner)) {
    return (
      isMaskerArgument(inner.whenTrue, maskers, identity, depth + 1) &&
      isMaskerArgument(inner.whenFalse, maskers, identity, depth + 1)
    );
  }

  return false;
}

export function isMasked(
  expression: ts.Node,
  maskers: ReadonlySet<string>,
  identity: IdentityInfo,
  depth = 0
): boolean {
  if (depth > 12) return false;
  const node = unwrap(expression);

  if (isConstant(node)) return true;

  if (ts.isIdentifier(node)) {
    const initializer = nearestInitializer(node, node.text);
    return initializer ? isMasked(initializer, maskers, identity, depth + 1) : false;
  }

  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    // Index 1 must be a masker (so `undefined` is refused); later args may also be constant
    // options such as `maskDeep`'s `depth`.
    const handedARealMasker = node.arguments
      .slice(1)
      .every(
        (argument, offset) =>
          isMaskerArgument(argument, maskers, identity) ||
          (offset > 0 && isConstant(unwrap(argument)))
      );
    if (ts.isIdentifier(callee) && maskers.has(callee.text)) return handedARealMasker;
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
      const method = callee.name.text;
      // Keep the `maskers.has` term: without it any object's `.maskSecrets(v)` call would be
      // accepted here.
      if (maskers.has(method) && isMaskerPropertyAccess(callee, maskers)) {
        return handedARealMasker;
      }
      if (method === 'map') {
        const callback = node.arguments[0];
        if (callback === undefined) return false;
        const inner = unwrap(callback);
        if (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner)) return false;
        const returns = returnedExpressions(inner);
        return returns.length > 0 && returns.every((r) => isMasked(r, maskers, identity, depth + 1));
      }
      if (MASK_PRESERVING_METHODS.has(method)) {
        return isMasked(callee.expression, maskers, identity, depth + 1);
      }
    }
    return false;
  }

  if (ts.isConditionalExpression(node)) {
    return (
      isMasked(node.whenTrue, maskers, identity, depth + 1) && isMasked(node.whenFalse, maskers, identity, depth + 1)
    );
  }

  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken ||
      operator === ts.SyntaxKind.PlusToken
    ) {
      return (
        isMasked(node.left, maskers, identity, depth + 1) && isMasked(node.right, maskers, identity, depth + 1)
      );
    }
    return false;
  }

  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((element) =>
      ts.isSpreadElement(element)
        ? isMasked(element.expression, maskers, identity, depth + 1)
        : isMasked(element, maskers, identity, depth + 1)
    );
  }

  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((property) => {
      if (ts.isPropertyAssignment(property)) {
        if (ts.isComputedPropertyName(property.name)) {
          if (!isMasked(property.name.expression, maskers, identity, depth + 1)) return false;
        }
        return isMasked(property.initializer, maskers, identity, depth + 1);
      }
      if (ts.isSpreadAssignment(property)) return isMasked(property.expression, maskers, identity, depth + 1);
      if (ts.isShorthandPropertyAssignment(property)) {
        const initializer = nearestInitializer(property, property.name.text);
        return initializer ? isMasked(initializer, maskers, identity, depth + 1) : false;
      }
      return false;
    });
  }

  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.every((span) => isMasked(span.expression, maskers, identity, depth + 1));
  }

  return false;
}

function isInterpolated(node: ts.Node): boolean {
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isTemplateSpan(current)) return true;
    current = current.parent;
  }
  return false;
}

function isJsonStringifyCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrap(node.expression);
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'JSON' &&
    ts.isIdentifier(callee.name) &&
    callee.name.text === 'stringify'
  );
}

export function normalizeExpression(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isConcatOperand(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current && ts.isParenthesizedExpression(current)) current = current.parent;
  return (
    current !== undefined &&
    ts.isBinaryExpression(current) &&
    current.operatorToken.kind === ts.SyntaxKind.PlusToken
  );
}

function bareMessageSinkForm(node: ts.Node): BareSinkForm | undefined {
  let current: ts.Node = node;
  while (current.parent && isTransparentWrapper(current.parent)) current = current.parent;
  const parent: ts.Node | undefined = current.parent;
  if (parent === undefined) return undefined;
  if (ts.isNewExpression(parent)) {
    if (!isErrorConstructor(parent.expression)) return undefined;
    return (parent.arguments ?? []).some((argument) => argument === current)
      ? 'error constructor'
      : undefined;
  }
  if (ts.isCallExpression(parent)) {
    const form = messageSinkCalleeForm(parent.expression);
    if (form === undefined) return undefined;
    return parent.arguments.some((argument) => argument === current) ? form : undefined;
  }
  return undefined;
}

/** Must accept exactly the wrappers that `unwrap` strips. */
export function isTransparentWrapper(node: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

function receiverNamesInclude(
  node: ts.Expression,
  allowed: ReadonlySet<string>,
  depth = 0
): boolean {
  if (depth > 8) return false;
  const inner = unwrap(node);
  if (ts.isIdentifier(inner)) return allowed.has(inner.text);
  if (ts.isPropertyAccessExpression(inner)) {
    if (ts.isIdentifier(inner.name) && allowed.has(inner.name.text)) return true;
    return receiverNamesInclude(inner.expression, allowed, depth + 1);
  }
  if (ts.isCallExpression(inner)) {
    return receiverNamesInclude(inner.expression, allowed, depth + 1);
  }
  return false;
}

export type BareSinkForm = 'logger call' | 'error factory' | 'error constructor';

function isErrorConstructor(expression: ts.Expression): boolean {
  const inner = unwrap(expression);
  const name = ts.isIdentifier(inner)
    ? inner.text
    : ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name)
      ? inner.name.text
      : undefined;
  return name !== undefined && name.endsWith('Error');
}

export function isErrorFactoryName(name: string): boolean {
  return MESSAGE_SINK_FACTORIES.has(name) || /^wrap[A-Za-z]*Error$/.test(name);
}

function messageSinkCalleeForm(expression: ts.Expression): BareSinkForm | undefined {
  const inner = unwrap(expression);
  const calleeName = ts.isIdentifier(inner)
    ? inner.text
    : ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name)
      ? inner.name.text
      : undefined;
  if (calleeName !== undefined && isErrorFactoryName(calleeName)) return 'error factory';
  if (!ts.isPropertyAccessExpression(inner) || !ts.isIdentifier(inner.name)) return undefined;
  if (!MESSAGE_SINK_LEVELS.has(inner.name.text)) return undefined;
  return receiverNamesInclude(inner.expression, MESSAGE_SINK_RECEIVERS) ? 'logger call' : undefined;
}

export interface AnalyzedFile {
  readonly sites: readonly StringifySite[];
  readonly maskerNames: number;
  readonly concatSites: number;
  readonly bareSinkSites: number;
  readonly bareSinkLocations: readonly string[];
  readonly fixpointTruncated: boolean;
}

/** The memo key (name, text, loaned maskers) must cover every input of the analysis. */
const analysisMemo = new Map<string, AnalyzedFile>();

export function analyzeFile(
  file: string,
  text: string,
  importedMaskers: ReadonlySet<string> = new Set()
): AnalyzedFile {
  const key = JSON.stringify([
    file,
    createHash('sha256').update(text).digest('hex'),
    [...importedMaskers],
  ]);
  let analyzed = analysisMemo.get(key);
  if (!analyzed) {
    analyzed = analyzeFileUncached(file, text, importedMaskers);
    analysisMemo.set(key, analyzed);
  }
  return {
    ...analyzed,
    sites: analyzed.sites.map((site) => ({ ...site })),
    bareSinkLocations: [...analyzed.bareSinkLocations],
  };
}

function analyzeFileUncached(
  file: string,
  text: string,
  importedMaskers: ReadonlySet<string>
): AnalyzedFile {
  const source = parseSource(file, text);
  const maskerSet = buildMaskerSet(source, importedMaskers);
  const sites: StringifySite[] = [];
  const bareSinkLocations: string[] = [];
  let concatSites = 0;

  const reachesAMasker = (argument: ts.Expression | undefined): boolean =>
    argument !== undefined &&
    isMasked(argument, maskersAt(argument, maskerSet), {
      identities: identitiesAt(argument, maskerSet),
      defaulters: maskerSet.defaulters,
    });

  const visit = (node: ts.Node): void => {
    if (isJsonStringifyCall(node) && !isInterpolated(node) && isConcatOperand(node)) {
      concatSites += 1;
    }
    if (isJsonStringifyCall(node) && !isInterpolated(node)) {
      const form = bareMessageSinkForm(node);
      if (form !== undefined && !reachesAMasker(node.arguments[0])) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        bareSinkLocations.push(`${file}:${line} (${form})`);
      }
    }
    if (isJsonStringifyCall(node) && isInterpolated(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const argument = node.arguments[0];
      const expression =
        argument === undefined ? '<no argument>' : normalizeExpression(argument.getText(source));
      sites.push({
        file,
        line,
        expression,
        verdict: reachesAMasker(argument) ? 'masked' : 'raw',
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return {
    sites,
    maskerNames: maskerSet.names.size + [...maskerSet.scoped.values()].reduce((n, s) => n + s.size, 0),
    concatSites,
    bareSinkSites: bareSinkLocations.length,
    bareSinkLocations,
    fixpointTruncated: maskerSet.fixpointTruncated,
  };
}

interface SelfProbe {
  readonly name: string;
  readonly source: string;
  readonly expected: readonly SiteVerdict[];
  readonly expectedConcat?: number;
  readonly expectedBareSink?: number;
  readonly expectedTruncated?: boolean;
}

const MASK_IMPORT = `import { maskDeep, maskerOrIdentity } from '../masked-retry-logger.js';`;

/**
 * Keep probes that expect `raw`: the floors cannot see a classifier that degrades to calling
 * everything masked.
 */
const SELF_PROBES: readonly SelfProbe[] = [
  {
    name: 'an object-literal SHORTHAND carrying a masked binding is a mask',
    source: `${MASK_IMPORT}
    function f(value: unknown, maskSecrets: SecretMasker) {
      const masked = maskDeep(value, maskSecrets);
      throw new Error(\`got \${JSON.stringify({ masked })}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'an object-literal SHORTHAND carrying a RAW binding is raw',
    source: `${MASK_IMPORT}
    function f(value: unknown) {
      const plain = value;
      throw new Error(\`got \${JSON.stringify({ plain })}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'the contract `?? identity` fallback keeps its LEFT arm a mask',
    source: `${MASK_IMPORT}
    function f(value: unknown, context?: { maskSecrets?: SecretMasker }) {
      throw new Error(
        \`got \${JSON.stringify(maskDeep(value, context?.maskSecrets ?? ((t: string) => t)))}\`
      );
    }`,
    expected: ['masked'],
  },
  {
    name: 'a `??` whose every arm is identity is raw',
    source: `${MASK_IMPORT}
    function f(value: unknown) {
      const noop = (t: string) => t;
      throw new Error(\`got \${JSON.stringify(maskDeep(value, noop ?? ((t: string) => t)))}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'the direct wrap is masked',
    source: `${MASK_IMPORT}
    function f(value: unknown, maskSecrets: SecretMasker) {
      throw new Error(\`got \${JSON.stringify(maskDeep(value, maskSecrets))}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'an ALIASED maskDeep import is still a mask',
    source: `import { maskDeep as deepMask } from '../masked-retry-logger.js';
    function f(value: unknown, maskSecrets: SecretMasker) {
      throw new Error(\`got \${JSON.stringify(deepMask(value, maskSecrets))}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'the bare context masker applied directly is a mask',
    source: `function f(value: string, context?: CreateContext) {
      const mask = context?.maskSecrets ?? ((t: string) => t);
      throw new Error(\`got \${JSON.stringify(mask(value))}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'a maskerOrIdentity-bound masker is a mask',
    source: `${MASK_IMPORT}
    function f(value: string, context?: CreateContext) {
      const mask = maskerOrIdentity(context?.maskSecrets);
      throw new Error(\`got \${JSON.stringify(mask(value))}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'a mask UPSTREAM of the stringify, through a const binding, is a mask',
    source: `function f(config: Record<string, unknown>, maskSecrets: SecretMasker) {
      const comment = typeof config['Comment'] === 'string' ? maskSecrets(config['Comment']) : '';
      return \`comment \${JSON.stringify(comment)}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a mask applied inside a .map() callback, upstream, is a mask',
    source: `function f(expected: string[], maskSecrets: SecretMasker) {
      const expectedSorted = [...expected].sort().map((a) => maskSecrets(a));
      return \`expected=\${JSON.stringify(expectedSorted)}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a locally RENAMED wrapper around the shared walk is a mask',
    source: `${MASK_IMPORT}
    function f(value: unknown, maskSecrets: SecretMasker) {
      const scrubLeaf = (v: unknown): unknown => maskDeep(v, maskSecrets);
      return \`got \${JSON.stringify(scrubLeaf(value))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a mask threaded through a HELPER PARAMETER is a mask',
    source: `${MASK_IMPORT}
    function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
      throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
    }
    function caller(value: unknown, maskSecrets: SecretMasker) {
      const maskLeaf = (v: unknown): unknown => maskDeep(v, maskSecrets);
      refuse(value, maskLeaf);
    }`,
    expected: ['masked'],
  },
  {
    name: 'a helper parameter ONE caller leaves unmasked is raw',
    source: `${MASK_IMPORT}
    function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
      throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
    }
    function a(value: unknown, maskSecrets: SecretMasker) {
      const maskLeaf = (v: unknown): unknown => maskDeep(v, maskSecrets);
      refuse(value, maskLeaf);
    }
    function b(value: unknown) {
      refuse(value);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a bare parameter is raw',
    source: `function f(value: unknown) {
      throw new Error(\`got \${JSON.stringify(value)}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a property-bag read is raw',
    source: `function f(properties: Record<string, unknown>) {
      throw new Error(\`got \${JSON.stringify(properties['Value'])}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a masker MENTIONED but not applied to this value is raw',
    source: `${MASK_IMPORT}
    function f(value: unknown, other: unknown, maskSecrets: SecretMasker) {
      const masked = maskDeep(other, maskSecrets);
      use(masked);
      throw new Error(\`got \${JSON.stringify(value)}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'masking the ELEMENTS but stringifying the pre-map array is raw',
    source: `function f(expected: string[], maskSecrets: SecretMasker) {
      const masked = expected.map((a) => maskSecrets(a));
      use(masked);
      return \`expected=\${JSON.stringify(expected)}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a .map() whose callback does NOT mask is raw',
    source: `function f(expected: string[]) {
      const shaped = expected.map((a) => a.trim());
      return \`expected=\${JSON.stringify(shaped)}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a conditional with ONE unmasked arm is raw',
    source: `function f(value: string, other: string, maskSecrets: SecretMasker) {
      const shown = value === '' ? maskSecrets(value) : other;
      return \`got \${JSON.stringify(shown)}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'an object literal with one raw member is raw',
    source: `function f(live: Record<string, unknown>, maskSecrets: SecretMasker) {
      return \`got \${JSON.stringify({ a: maskSecrets('x'), b: live['B'] })}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a sibling block’s masked binding does not credit an unrelated site',
    source: `function f(value: unknown, maskSecrets: SecretMasker) {
      { const shown = maskSecrets('x'); use(shown); }
      return \`got \${JSON.stringify(shown)}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a JSON.parse result is raw',
    source: `function f(text: string) {
      const parsed: unknown = JSON.parse(text);
      throw new Error(\`bad payload \${JSON.stringify(parsed)}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a NON-interpolated JSON.stringify is not a site at all',
    source: `function f(value: unknown) {
      return JSON.stringify(value);
    }`,
    expected: [],
  },
  {
    name: 'a string constant is masked (it cannot carry a secret)',
    source: `function f() {
      return \`got \${JSON.stringify('literal')}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'BOTH sites on one line are classified independently',
    source: `function f(a: string[], b: string[], maskSecrets: SecretMasker) {
      const masked = a.map((x) => maskSecrets(x));
      return \`x=\${JSON.stringify(masked)} y=\${JSON.stringify(b)}\`;
    }`,
    expected: ['masked', 'raw'],
  },
  {
    name: 'a MULTI-LINE site is found and classified',
    source: `${MASK_IMPORT}
    function f(value: unknown, maskSecrets: SecretMasker) {
      return \`got \${JSON.stringify(
        maskDeep(value, maskSecrets)
      )}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a multi-line RAW site is found too',
    source: `function f(value: unknown) {
      return \`got \${JSON.stringify(
        value
      )}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a maskerOrIdentity(undefined) binding is NOT a mask',
    source: `${MASK_IMPORT}
    const IDENTITY: MaskerFn = maskerOrIdentity(undefined);
    function f(value: unknown) {
      throw new Error(\`got \${JSON.stringify(IDENTITY(value))}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a maskerOrIdentity() binding with NO argument is NOT a mask',
    source: `${MASK_IMPORT}
    const IDENTITY: MaskerFn = maskerOrIdentity();
    function f(value: unknown) {
      throw new Error(\`got \${JSON.stringify(IDENTITY(value))}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a MaskerFn-typed binding assigned the identity function is NOT a mask',
    source: `function f(value: unknown) {
      const mask: MaskerFn = (t) => t;
      throw new Error(\`got \${JSON.stringify(mask(value))}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'the contract default keeps its capability arm, so it IS a mask',
    source: `function f(value: string, context?: CreateContext) {
      const mask: MaskerFn = context?.maskSecrets ?? ((t: string) => t);
      throw new Error(\`got \${JSON.stringify(mask(value))}\`);
    }`,
    expected: ['masked'],
  },
  {
    name: 'the shared walk handed a named IDENTITY constant is NOT a mask',
    source: `${MASK_IMPORT}
    const IDENT: MaskerFn = maskerOrIdentity(undefined);
    function f(properties: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(properties, IDENT))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'the same, with no type annotation on the constant, is NOT a mask',
    source: `${MASK_IMPORT}
    const IDENT = maskerOrIdentity(undefined);
    function f(properties: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(properties, IDENT))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'the shared walk handed an INLINE identity arrow is NOT a mask',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(properties, (t) => t))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'an identity reached through a SECOND binding hop is NOT a mask',
    source: `${MASK_IMPORT}
    const HOP_A: MaskerFn = maskerOrIdentity(undefined);
    const HOP_B = HOP_A;
    function f(properties: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(properties, HOP_B))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'the shared walk handed a REAL capability is still a mask',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, context?: CreateContext) {
      return \`got \${JSON.stringify(maskDeep(properties, maskerOrIdentity(context?.maskSecrets)))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a hand-rolled no-op FUNCTION DECLARATION is not the shared capability',
    source: `${MASK_IMPORT}
    function noMask(value: unknown): unknown { return value; }
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, noMask))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'an identity CAST to MaskerFn is not the shared capability',
    source: `${MASK_IMPORT}
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, ((t) => t) as MaskerFn))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'an arbitrary OBJECT PROPERTY is not the shared capability',
    source: `${MASK_IMPORT}
    const bag = { m: (t: unknown) => t };
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, bag.m))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a helper that FORWARDS a received masker stays a mask',
    source: `${MASK_IMPORT}
    function forward(value: unknown, mask: MaskerFn) {
      return \`got \${JSON.stringify(maskDeep(value, mask))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'an ANNOTATED MaskerFn bound to an identity function declaration is refused',
    source: `${MASK_IMPORT}
    function noMask(value: unknown): unknown { return value; }
    const FAKE: MaskerFn = noMask;
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, FAKE))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'KNOWN BOUND: a no-op ANNOTATED MaskerFn is believed',
    source: `${MASK_IMPORT}
    function noMask(value: unknown): unknown { return structuredClone(value); }
    const FAKE: MaskerFn = noMask;
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, FAKE))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'KNOWN BOUND: a no-op named `maskSecrets` on any object is believed',
    source: `${MASK_IMPORT}
    const bag = { maskSecrets: (t: unknown) => t };
    function f(p: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(p, bag.maskSecrets))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a maskDeep from a same-SUFFIX but different module is NOT the shared walk',
    source: `import { maskDeep } from './my-masked-retry-logger.js';
    function f(value: unknown, maskSecrets: SecretMasker) {
      throw new Error(\`got \${JSON.stringify(maskDeep(value, maskSecrets))}\`);
    }`,
    expected: ['raw'],
  },
  {
    name: 'a chain of mask-PRESERVING array methods keeps the mask',
    source: `function f(values: string[], m: MaskerFn) {
      const masked = values.map((v) => m(v));
      return \`got \${JSON.stringify(masked.filter(Boolean).sort().slice(0, 3))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a mask-preserving chain over a RAW receiver stays raw',
    source: `function f(values: string[]) {
      return \`got \${JSON.stringify(values.filter(Boolean).sort())}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a `+` / `&&` composition of masked operands is masked',
    source: `function f(a: string, b: string, m: MaskerFn) {
      return \`x=\${JSON.stringify(m(a) + m(b))} y=\${JSON.stringify(m(a) && m(b))}\`;
    }`,
    expected: ['masked', 'masked'],
  },
  {
    name: 'a `+` / `&&` composition with ONE raw operand is raw',
    source: `function f(a: string, b: string, m: MaskerFn) {
      return \`x=\${JSON.stringify(m(a) + b)} y=\${JSON.stringify(b && m(a))}\`;
    }`,
    expected: ['raw', 'raw'],
  },
  {
    name: 'a TEMPLATE whose every span is masked is masked',
    source: `function f(a: string, m: MaskerFn) {
      return \`got \${JSON.stringify(\`[\${m(a)}]\`)}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a TEMPLATE with one raw span is raw',
    source: `function f(a: string, b: string, m: MaskerFn) {
      return \`got \${JSON.stringify(\`[\${m(a)}:\${b}]\`)}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a string-CONCAT stringify is counted but is not a site',
    source: `function f(value: unknown) {
      throw new Error('got ' + JSON.stringify(value));
    }`,
    expected: [],
    expectedConcat: 1,
  },
  {
    name: 'a masker method called on `this` is a mask',
    source: `${MASK_IMPORT}
    class P {
      private maskLeaf(value: unknown, maskSecrets: SecretMasker) {
        return maskDeep(value, maskSecrets);
      }
      run(properties: Record<string, unknown>, maskSecrets: SecretMasker) {
        return \`got \${JSON.stringify(this.maskLeaf(properties, maskSecrets))}\`;
      }
    }`,
    expected: ['masked'],
  },
  {
    name: 'the same masker NAME on a FOREIGN receiver is NOT a mask',
    source: `${MASK_IMPORT}
    class P {
      private maskLeaf(value: unknown, maskSecrets: SecretMasker) {
        return maskDeep(value, maskSecrets);
      }
      run(properties: Record<string, unknown>, maskSecrets: SecretMasker) {
        const junk = { maskLeaf: (t: unknown) => t };
        return \`got \${JSON.stringify(junk.maskLeaf(properties, maskSecrets))}\`;
      }
    }`,
    expected: ['raw'],
  },
  {
    name: 'a masker method on `this` in the ARGUMENT position is a mask',
    source: `${MASK_IMPORT}
    class P {
      private maskLeaf(value: unknown, maskSecrets: SecretMasker) {
        return maskDeep(value, maskSecrets);
      }
      run(properties: Record<string, unknown>) {
        return \`got \${JSON.stringify(maskDeep(properties, this.maskLeaf))}\`;
      }
    }`,
    expected: ['masked'],
  },
  {
    name: 'the same NAME off a foreign receiver in the ARGUMENT position is raw',
    source: `${MASK_IMPORT}
    class P {
      private maskLeaf(value: unknown, maskSecrets: SecretMasker) {
        return maskDeep(value, maskSecrets);
      }
      run(properties: Record<string, unknown>) {
        const junk = { maskLeaf: (t: unknown) => t };
        return \`got \${JSON.stringify(maskDeep(properties, junk.maskLeaf))}\`;
      }
    }`,
    expected: ['raw'],
  },
  {
    name: 'an unmasked DELETE arm does not red its masked CREATE sibling',
    source: `${MASK_IMPORT}
    class P {
      create(properties: Record<string, unknown>, context?: CreateContext) {
        const mask = maskerOrIdentity(context?.maskSecrets);
        throw new Error(\`create \${JSON.stringify(maskDeep(properties, mask))}\`);
      }
      delete(properties: Record<string, unknown>) {
        const mask = maskerOrIdentity(undefined);
        throw new Error(\`delete \${JSON.stringify(maskDeep(properties, mask))}\`);
      }
    }`,
    expected: ['masked', 'raw'],
  },
  {
    name: 'a MODULE-scope identity still reds every function that names it',
    source: `${MASK_IMPORT}
    const mask = maskerOrIdentity(undefined);
    class P {
      create(properties: Record<string, unknown>) {
        throw new Error(\`create \${JSON.stringify(maskDeep(properties, mask))}\`);
      }
      delete(properties: Record<string, unknown>) {
        throw new Error(\`delete \${JSON.stringify(maskDeep(properties, mask))}\`);
      }
    }`,
    expected: ['raw', 'raw'],
  },
  {
    name: 'a sibling function’s REAL masker does not credit the arm that refused it',
    source: `${MASK_IMPORT}
    class P {
      create(properties: Record<string, unknown>, context?: CreateContext) {
        const mask = maskerOrIdentity(context?.maskSecrets);
        throw new Error(\`create \${JSON.stringify(mask(properties))}\`);
      }
      delete(properties: Record<string, unknown>) {
        const mask = maskerOrIdentity(undefined);
        throw new Error(\`delete \${JSON.stringify(mask(properties))}\`);
      }
    }`,
    expected: ['masked', 'raw'],
  },
  {
    name: 'a trailing CONSTANT option does not unmask the call',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, maskSecrets: SecretMasker) {
      return \`got \${JSON.stringify(maskDeep(properties, maskSecrets, 1))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'the option relaxation does NOT reach index 1, so `maskDeep(v, undefined)` is raw',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>) {
      return \`got \${JSON.stringify(maskDeep(properties, undefined))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a NON-constant extra argument is still refused',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, maskSecrets: SecretMasker, opts: unknown) {
      return \`got \${JSON.stringify(maskDeep(properties, maskSecrets, opts))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a `?:` whose BOTH arms are maskers is a mask',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, a: SecretMasker, b: SecretMasker, flag: boolean) {
      return \`got \${JSON.stringify(maskDeep(properties, flag ? a : b))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a `?:` with ONE identity arm is NOT a mask',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, a: SecretMasker, flag: boolean) {
      return \`got \${JSON.stringify(maskDeep(properties, flag ? a : ((t: string) => t)))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a bare `logger.warn(JSON.stringify(x))` is counted but is not a site',
    source: `function f(value: unknown, logger: { warn(m: string): void }) {
      logger.warn(JSON.stringify(value));
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a bare `this.logger.debug(JSON.stringify(x))` is counted too',
    source: `class P {
      private readonly logger = { debug(m: string) { return m; } };
      run(value: unknown) {
        this.logger.debug(JSON.stringify(value));
      }
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a bare `new ProvisioningError(JSON.stringify(x))` is counted too',
    source: `function f(value: unknown) {
      throw new ProvisioningError(JSON.stringify(value));
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a LEVEL-named method on a non-logger receiver is not a sink',
    source: `function f(value: unknown, metrics: { warn(m: string): void }, report: { error(m: string): void }) {
      metrics.warn(JSON.stringify(value));
      report.error(JSON.stringify(value));
    }`,
    expected: [],
  },
  {
    name: 'a stringify handed to a NON-sink call is not counted',
    source: `function f(value: unknown) {
      return Buffer.from(JSON.stringify(value));
    }`,
    expected: [],
  },
  {
    name: 'a named wrapper around an IDENTITY binding does NOT launder it',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>) {
      const mask = maskerOrIdentity(undefined);
      const maskLeaf = (v: unknown): unknown => maskDeep(v, mask);
      return \`got \${JSON.stringify(maskLeaf(properties))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a named wrapper around a REAL capability is still a mask',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, context?: CreateContext) {
      const mask = maskerOrIdentity(context?.maskSecrets);
      const maskLeaf = (v: unknown): unknown => maskDeep(v, mask);
      return \`got \${JSON.stringify(maskLeaf(properties))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'an INLINE wrapper around an identity binding is refused too',
    source: `${MASK_IMPORT}
    function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
      throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
    }
    function caller(value: unknown) {
      const mask = maskerOrIdentity(undefined);
      refuse(value, (v: unknown) => maskDeep(v, mask));
    }`,
    expected: ['raw'],
  },
  {
    name: 'a wrapper handing the walk `undefined` is NOT a masker',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>) {
      const maskLeaf = (v: unknown): unknown => maskDeep(v, undefined);
      return \`got \${JSON.stringify(maskLeaf(properties))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'a wrapper handing the walk `null` is NOT a masker',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>) {
      const maskLeaf = (v: unknown): unknown => maskDeep(v, null);
      return \`got \${JSON.stringify(maskLeaf(properties))}\`;
    }`,
    expected: ['raw'],
  },
  {
    name: 'an INLINE wrapper handing the walk `undefined` is NOT a masker',
    source: `${MASK_IMPORT}
    function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
      throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
    }
    function caller(value: unknown) {
      refuse(value, (v: unknown) => maskDeep(v, undefined));
    }`,
    expected: ['raw'],
  },
  {
    name: 'a wrapper handing the walk a real masker AND a depth option IS a masker',
    source: `${MASK_IMPORT}
    function f(properties: Record<string, unknown>, maskSecrets: SecretMasker) {
      const maskLeaf = (v: unknown): unknown => maskDeep(v, maskSecrets, 1);
      return \`got \${JSON.stringify(maskLeaf(properties))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a factory throw `this.wrapError(JSON.stringify(x))` is counted',
    source: `class P {
      private wrapError(message: string): Error { return new Error(message); }
      run(value: unknown): never {
        throw this.wrapError(JSON.stringify(value));
      }
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a CHAINED logger receiver is counted',
    source: `declare function getLogger(): { child(n: string): { warn(m: string): void } };
    function f(value: unknown) {
      getLogger().child('SNSTopicProvider').warn(JSON.stringify(value));
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'an `options.warn(...)` sink is counted',
    source: `function f(value: unknown, options: { warn(m: string): void }) {
      options.warn(JSON.stringify(value));
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a factory-NAMED call that is not one of the error factories is not a sink',
    source: `class P {
      private buildPayload(message: string): string { return message; }
      run(value: unknown): string {
        return this.buildPayload(JSON.stringify(value));
      }
    }`,
    expected: [],
  },
  {
    name: 'a growth chain that does NOT converge reports itself truncated',
    // Each link is declared above its dependency, so growth gains one per round and hits the round
    // cap. Do not reorder.
    source: `import { maskDeep } from '../masked-retry-logger.js';
    function f(p: Record<string, unknown>, m: SecretMasker) {
      const w11 = (v: unknown): unknown => w10(v);
      const w10 = (v: unknown): unknown => w9(v);
      const w9 = (v: unknown): unknown => w8(v);
      const w8 = (v: unknown): unknown => w7(v);
      const w7 = (v: unknown): unknown => w6(v);
      const w6 = (v: unknown): unknown => w5(v);
      const w5 = (v: unknown): unknown => w4(v);
      const w4 = (v: unknown): unknown => w3(v);
      const w3 = (v: unknown): unknown => w2(v);
      const w2 = (v: unknown): unknown => w1(v);
      const w1 = (v: unknown): unknown => maskDeep(v, m);
      return \`got \${JSON.stringify(w11(p))}\`;
    }`,
    expected: ['raw'],
    expectedTruncated: true,
  },
  {
    name: 'a NINE-link chain converges, so the flag discriminates',
    source: `import { maskDeep } from '../masked-retry-logger.js';
    function f(p: Record<string, unknown>, m: SecretMasker) {
      const w9 = (v: unknown): unknown => w8(v);
      const w8 = (v: unknown): unknown => w7(v);
      const w7 = (v: unknown): unknown => w6(v);
      const w6 = (v: unknown): unknown => w5(v);
      const w5 = (v: unknown): unknown => w4(v);
      const w4 = (v: unknown): unknown => w3(v);
      const w3 = (v: unknown): unknown => w2(v);
      const w2 = (v: unknown): unknown => w1(v);
      const w1 = (v: unknown): unknown => maskDeep(v, m);
      return \`got \${JSON.stringify(w9(p))}\`;
    }`,
    expected: ['masked'],
  },
  {
    name: 'a MASKED factory throw is correct code and is NOT counted',
    source: `${MASK_IMPORT}
    class P {
      private wrapError(message: string): Error { return new Error(message); }
      run(value: unknown, maskSecrets: SecretMasker): never {
        throw this.wrapError(JSON.stringify(maskDeep(value, maskSecrets)));
      }
    }`,
    expected: [],
  },
  {
    name: 'an UNMASKED factory throw is still counted',
    source: `class P {
      private wrapError(message: string): Error { return new Error(message); }
      run(properties: Record<string, unknown>): never {
        throw this.wrapError(JSON.stringify(properties));
      }
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a MASKED logger sink is NOT counted',
    source: `${MASK_IMPORT}
    function f(value: unknown, maskSecrets: SecretMasker, logger: { warn(m: string): void }) {
      logger.warn(JSON.stringify(maskDeep(value, maskSecrets)));
    }`,
    expected: [],
  },
  {
    name: 'a `wrap<X>Error` the name list never mentioned is counted',
    source: `class P {
      private wrapDeleteError(message: string): Error { return new Error(message); }
      run(properties: Record<string, unknown>): never {
        throw this.wrapDeleteError(JSON.stringify(properties));
      }
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a CAST argument does not smuggle a bare sink past the counter',
    source: `function f(properties: Record<string, unknown>, logger: { warn(m: string): void }) {
      logger.warn(JSON.stringify(properties) as string);
    }`,
    expected: [],
    expectedBareSink: 1,
  },
  {
    name: 'a sink whose argument is a TEMPLATE is a SITE, not a bare-sink count',
    source: `function f(value: unknown, logger: { warn(m: string): void }) {
      logger.warn(\`got \${JSON.stringify(value)}\`);
    }`,
    expected: ['raw'],
  },
];

/**
 * `ran` must be counted inside the probe loop, never taken from SELF_PROBES.length, so a loop that
 * does not run is detected.
 */
export interface SelfProbeOutcome {
  failures: string[];
  ran: number;
}

export function runSelfProbes(): SelfProbeOutcome {
  const failures: string[] = [];
  let ran = 0;
  for (const probe of SELF_PROBES) {
    ran++;
    let analyzed: AnalyzedFile;
    try {
      analyzed = analyzeFile(`self-probe/${probe.name}.ts`, probe.source);
    } catch (error) {
      failures.push(
        `self-probe "${probe.name}" threw: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    const actual = analyzed.sites.map((s) => s.verdict);
    if (actual.length !== probe.expected.length || actual.some((v, i) => v !== probe.expected[i])) {
      failures.push(
        `self-probe "${probe.name}": expected [${probe.expected.join(', ')}], got [${actual.join(', ')}]`
      );
    }
    const expectedConcat = probe.expectedConcat ?? 0;
    if (analyzed.concatSites !== expectedConcat) {
      failures.push(
        `self-probe "${probe.name}": expected ${expectedConcat} concat site(s), got ` +
          `${analyzed.concatSites}`
      );
    }
    const expectedBareSink = probe.expectedBareSink ?? 0;
    if (analyzed.bareSinkSites !== expectedBareSink) {
      failures.push(
        `self-probe "${probe.name}": expected ${expectedBareSink} bare message-sink site(s), got ` +
          `${analyzed.bareSinkSites}`
      );
    }
    const expectedTruncated = probe.expectedTruncated ?? false;
    if (analyzed.fixpointTruncated !== expectedTruncated) {
      failures.push(
        `self-probe "${probe.name}": expected fixpointTruncated=${expectedTruncated}, got ` +
          `${analyzed.fixpointTruncated}`
      );
    }
  }
  return { failures, ran };
}

export function auditExemptions(sites: readonly StringifySite[]): string[] {
  const failures: string[] = [];
  for (const entry of EXEMPT) {
    const matches = sites.filter(
      (site) => site.file === entry.file && site.expression === entry.expression
    );
    if (matches.length === 0) {
      failures.push(
        `exempt site ${entry.file} \`${entry.expression}\` no longer exists (reason on file: ` +
          `"${entry.reason}") — drop the entry`
      );
      continue;
    }
    const masked = matches.filter((site) => site.verdict === 'masked');
    if (masked.length > 0) {
      failures.push(
        `exempt site ${entry.file} \`${entry.expression}\` is now MASKED (reason on file: ` +
          `"${entry.reason}") — the mask moved UPSTREAM while the expression text stayed the ` +
          `same, so the exemption no longer covers anything; drop the entry`
      );
    }
    const covered = matches.length - masked.length;
    if (covered !== entry.count && masked.length === 0) {
      failures.push(
        `exempt site ${entry.file} \`${entry.expression}\` matches ${covered} unmasked site(s), ` +
          `the entry claims ${entry.count} — a same-spelled sibling is a NEW defect, not a ` +
          `covered one; split the entry or fix the site`
      );
    }
  }
  return failures;
}

function exemptionFor(site: StringifySite): Exemption | undefined {
  return EXEMPT.find(
    (entry) => entry.file === site.file && entry.expression === site.expression
  );
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch (error) {
      throw new ScanFailure(
        `cannot read directory ${current}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(full).isDirectory();
      } catch (error) {
        throw new ScanFailure(
          `cannot stat ${full}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (isDirectory) walk(full);
      else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

const companionMaskerSets = new WeakMap<ts.SourceFile, Map<string, MaskerSet>>();

/** Cached MaskerSets are shared across calls: callers must not mutate them. */
function companionMaskerSet(source: ts.SourceFile, seeds: ReadonlySet<string>): MaskerSet {
  let bySeeds = companionMaskerSets.get(source);
  if (!bySeeds) {
    bySeeds = new Map();
    companionMaskerSets.set(source, bySeeds);
  }
  const key = JSON.stringify([...seeds]);
  let set = bySeeds.get(key);
  if (!set) {
    set = buildMaskerSet(source, seeds);
    bySeeds.set(key, set);
  }
  return set;
}

export function companionImportedMaskers(input: readonly string[]): Map<string, Set<string>> {
  const files = input.map((f) => resolve(f));
  const imported = new Map<string, Set<string>>();
  const fileSet = new Set(files);
  for (const provider of files) {
    const group = companionFiles(provider).filter((f) => fileSet.has(f));
    if (group.length === 0) continue;
    group.push(provider);
    const sources = new Map(group.map((f) => [f, parseSource(f, readFileSync(f, 'utf8'))]));
    const exported = new Map<string, Set<string>>();
    for (let round = 0; round < MAX_FIXPOINT_ROUNDS; round += 1) {
      let changed = false;
      for (const [file, source] of sources) {
        const seeds = new Set<string>();
        for (const stmt of source.statements) {
          if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
          const bindings = stmt.importClause?.namedBindings;
          if (!bindings || !ts.isNamedImports(bindings)) continue;
          const target = resolve(dirname(file), stmt.moduleSpecifier.text.replace(/\.js$/, '.ts'));
          const theirs = exported.get(target);
          if (theirs === undefined) continue;
          for (const element of bindings.elements) {
            if (theirs.has((element.propertyName ?? element.name).text)) seeds.add(element.name.text);
          }
        }
        imported.set(file, seeds);
        const { names, identities, defaulters } = companionMaskerSet(source, seeds);
        const mine = exported.get(file) ?? new Set<string>();
        for (const stmt of source.statements) {
          const declared = ts.isFunctionDeclaration(stmt) ? stmt.name && [stmt.name.text] : undefined;
          if (!declared || !isExportedDeclaration(stmt)) continue;
          // Never credit on pool membership alone: the pool holds masker PARAMETER names, so an
          // exported identity function can be in it.
          if (!ts.isFunctionDeclaration(stmt) || !wrapsFirstParameter(stmt, names, { identities, defaulters })) continue;
          for (const name of declared) {
            if (names.has(name) && !mine.has(name)) {
              mine.add(name);
              changed = true;
            }
          }
        }
        exported.set(file, mine);
      }
      if (!changed) break;
    }
  }
  return imported;
}

function cloudControlFamily(providersDir: string): string[] {
  const file = resolve(providersDir, '..', CLOUD_CONTROL_FILE);
  const dir = resolve(providersDir, '..', CLOUD_CONTROL_DIR);
  const statOrAbsent = (path: string): ReturnType<typeof statSync> | undefined => {
    try {
      return statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ScanFailure(
        `cannot stat ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };
  const missing = (what: string): ScanFailure =>
    new ScanFailure(
      `the Cloud Control provider family's ${what} is missing next to ${providersDir} — it is ` +
        `in scope for issue #5880; if it moved, update CLOUD_CONTROL_FILE / CLOUD_CONTROL_DIR ` +
        `rather than dropping the coverage`
    );
  if (!statOrAbsent(file)?.isFile()) throw missing(`class file ${CLOUD_CONTROL_FILE}`);
  if (!statOrAbsent(dir)?.isDirectory()) throw missing(`directory ${CLOUD_CONTROL_DIR}/`);
  return [file, ...listSourceFiles(dir)];
}

export function buildReport(providersDir: string): MaskReport {
  const files = listSourceFiles(providersDir);
  for (const extra of EXTRA_FILES) {
    const full = resolve(providersDir, '..', extra);
    try {
      statSync(full);
    } catch {
      throw new ScanFailure(
        `extra scanned file ${extra} is missing next to ${providersDir} — it was in scope for ` +
          `issue #2178; if it moved, update EXTRA_FILES rather than dropping the coverage`
      );
    }
    files.push(full);
  }
  const cloudControl = cloudControlFamily(providersDir);
  files.push(...cloudControl);
  const cloudControlSet = new Set(cloudControl);

  const sites: StringifySite[] = [];
  let cloudControlSites = 0;
  let maskerNames = 0;
  let concatSites = 0;
  const bareSinkFiles: string[] = [];
  const truncatedFiles: string[] = [];
  const imported = companionImportedMaskers(files);

  for (const file of files) {
    // A scratch-copy run must produce the same paths as the real tree, or EXEMPT keys stop
    // matching.
    const rel = isInsideDirectory(REPO_ROOT, file)
      ? relative(REPO_ROOT, file)
      : join(PROVIDERS_ROOT_REL, relative(providersDir, file));
    const analyzed = analyzeFile(rel, readFileSync(file, 'utf8'), imported.get(resolve(file)));
    maskerNames += analyzed.maskerNames;
    concatSites += analyzed.concatSites;
    bareSinkFiles.push(...analyzed.bareSinkLocations);
    if (analyzed.fixpointTruncated) truncatedFiles.push(rel);
    if (cloudControlSet.has(file)) cloudControlSites += analyzed.sites.length;
    for (const site of analyzed.sites) {
      const exemption = site.verdict === 'raw' ? exemptionFor(site) : undefined;
      sites.push(
        exemption ? { ...site, verdict: 'exempt', reason: exemption.reason } : site
      );
    }
  }

  return {
    filesScanned: files.length,
    cloudControlFiles: files.filter((file) => cloudControlSet.has(file)).length,
    cloudControlSites,
    filesWithSites: new Set(sites.map((s) => s.file)).size,
    sites: sites.length,
    masked: sites.filter((s) => s.verdict === 'masked').length,
    raw: sites.filter((s) => s.verdict === 'raw').length,
    exempt: sites.filter((s) => s.verdict === 'exempt').length,
    maskerNames,
    concatSites,
    bareSinkSites: bareSinkFiles.length,
    bareSinkFiles,
    fixpointTruncations: truncatedFiles.length,
    truncatedFiles,
    siteList: sites,
  };
}

export function isInsideDirectory(root: string, file: string): boolean {
  const trim = (path: string): string =>
    path.length > 1 && path.endsWith(sep) ? path.slice(0, -sep.length) : path;
  const normalizedRoot = trim(normalize(root));
  const normalizedFile = trim(normalize(file));
  if (normalizedFile === normalizedRoot) return true;
  return normalizedFile.startsWith(`${normalizedRoot}${sep}`);
}

export interface CriticIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const PROCESS_IO: CriticIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

export interface CriticRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCritic(
  argv: readonly string[],
  runProbes: () => SelfProbeOutcome = runSelfProbes
): CriticRun {
  let stdout = '';
  let stderr = '';
  const status = main(argv, runProbes, {
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
  });
  return { status, stdout, stderr };
}

export function main(
  argv: readonly string[],
  runProbes: () => SelfProbeOutcome = runSelfProbes,
  io: CriticIo = PROCESS_IO
): number {
  let providersDir = DEFAULT_PROVIDERS_DIR;
  let json = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--providers-dir=')) {
      providersDir = resolve(arg.slice('--providers-dir='.length));
    } else {
      io.err(`Unrecognized argument: ${arg}\n`);
      return 2;
    }
  }

  const failures: string[] = [];

  const probes = runProbes();
  failures.push(...probes.failures);
  if (probes.ran < MIN_SELF_PROBES) {
    failures.push(
      `ran ${probes.ran} self-probe(s), expected at least ${MIN_SELF_PROBES}. The self-probe ` +
        `channel is what stops this critic collapsing toward green, so a run that evaluates ` +
        `almost none of them proves nothing — see MIN_SELF_PROBES.`
    );
  }

  let report: MaskReport;
  try {
    report = buildReport(providersDir);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
    return emitFailures(failures, io);
  }

  {
    if (json) {
      io.out(
        `${JSON.stringify({ ...report, selfProbesRun: probes.ran }, null, 2)}\n`
      );
    }

    failures.push(...auditExemptions(report.siteList));

    const floors: [number, number, string][] = [
      [report.filesScanned, MIN_FILES_SCANNED, 'source files scanned'],
      [report.sites, MIN_SITES, 'interpolated `JSON.stringify` sites found'],
      [report.masked, MIN_MASKED_SITES, 'pre-stringify masked sites'],
      [report.filesWithSites, MIN_FILES_WITH_SITES, 'files carrying a site'],
      [report.maskerNames, MIN_MASKER_NAMES, 'derived masker names'],
      [report.cloudControlFiles, MIN_CLOUD_CONTROL_FILES, 'Cloud Control family files scanned'],
      [
        report.cloudControlSites,
        MIN_CLOUD_CONTROL_SITES,
        'interpolated `JSON.stringify` sites in the Cloud Control family',
      ],
    ];
    for (const [actual, minimum, label] of floors) {
      if (actual < minimum) {
        failures.push(`found ${actual} ${label}, expected at least ${minimum} (scan regression?)`);
      }
    }

    if (report.bareSinkSites > MAX_BARE_SINK_SITES) {
      failures.push(
        `found ${report.bareSinkSites} UNMASKED call(s) handing a stringify STRAIGHT to a ` +
          `message sink, expected at most ${MAX_BARE_SINK_SITES}: ` +
          `${report.bareSinkFiles.join(', ')}. That spelling reaches the SAME sink as the ` +
          `template form and is NOT classified by this critic — the population was measured at ` +
          `zero, which is the only reason widening it was deferred (issue #2269). Mask the value ` +
          `(\`maskDeep(<value>, maskerOrIdentity(context?.maskSecrets))\`), or write the site ` +
          `as a template (\`\${JSON.stringify(x)}\`) so it is classified, or widen the ` +
          `population here and re-calibrate the floors.`
      );
    }

    if (report.fixpointTruncations > 0) {
      failures.push(
        `${report.fixpointTruncations} file(s) hit the ${MAX_FIXPOINT_ROUNDS}-round masker-set ` +
          `growth cap without converging, so their masker set is TRUNCATED and every verdict ` +
          `computed from it under-credits — and a truncated file's sites can still read ` +
          `\`masked\`, so nothing else in this run points at it: ` +
          `${report.truncatedFiles.join(', ')}. Raise MAX_FIXPOINT_ROUNDS after checking the ` +
          `growth rules are not cycling.`
      );
    }

    if (report.concatSites > MAX_CONCAT_SITES) {
      failures.push(
        `found ${report.concatSites} \`'text ' + JSON.stringify(...)\` concatenation(s), expected ` +
          `at most ${MAX_CONCAT_SITES}. That spelling reaches the SAME sinks as the template form ` +
          `and is NOT classified by this critic — the population was measured at zero, which is ` +
          `the only reason widening it was deferred. Write the site as a template ` +
          `(\`\${JSON.stringify(x)}\`) so it is fenced, or widen the population here and ` +
          `re-calibrate the floors.`
      );
    }

    for (const site of report.siteList) {
      if (site.verdict !== 'raw') continue;
      failures.push(
        `${site.file}:${site.line}: \`JSON.stringify(${site.expression})\` is interpolated into a ` +
          `message with NO masker anywhere upstream. A provider's \`properties\` bag arrives ` +
          `RESOLVED, so a \`{{resolve:secretsmanager:...}}\` scalar is already PLAINTEXT here, and ` +
          `masking the FINISHED message cannot recover it: \`JSON.stringify\` escapes \`"\` / \`\\\` ` +
          `/ newlines so the secret no longer OCCURS in the line, and a message is always longer ` +
          `than the value inside it so only \`maskSecretsInText\`'s >= 4-character SUBSTRING arm ` +
          `is reachable. Mask the VALUE first — \`maskDeep(<value>, maskerOrIdentity(` +
          `context?.maskSecrets))\` from \`src/provisioning/masked-retry-logger.ts\` — or mask it ` +
          `anywhere upstream on this path; both are accepted. Reference: ` +
          `src/provisioning/providers/ssm-parameter/create.ts, rule: ` +
          `.claude/rules/provider-masking.md.`
      );
    }
  }

  if (failures.length > 0) return emitFailures(failures, io);

  // Under `--json`, stdout carries data only, so the summary goes to stderr.
  const summary = json ? io.err : io.out;
  summary(
    `provider secret-mask check OK — ${report.filesScanned} files scanned, ` +
      `${report.sites} interpolated \`JSON.stringify\` sites across ${report.filesWithSites} ` +
      `files, ${report.masked} masked before stringify via ${report.maskerNames} derived masker ` +
      `names (${report.exempt} exempt site(s), each re-audited)\n`
  );
  return 0;
}

function emitFailures(failures: readonly string[], io: CriticIo): number {
  io.err(`provider secret-mask check FAILED (${failures.length} problems)\n\n`);
  for (const failure of failures) io.err(`  - ${failure}\n`);
  io.err('\n');
  return 1;
}

/**
 * Compare realpaths, not URL strings: symlinks or percent-encoding would mismatch and exit 0
 * having checked nothing.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Not `process.exit()`: it truncates a large `--json` payload on a pipe.
  process.exitCode = main(process.argv.slice(2));
}
