import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { type LoadedReport, loadReport, type SiteRow } from './gen-provider-replace-branches.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

export type Shape =
  | 'provider-delete-call'
  | 'deferral-exit'
  | 'gate-argument'
  | 'provider-replace-in-update'
  | 'provider-own-delete';

export const SHAPES: readonly Shape[] = [
  'provider-delete-call',
  'deferral-exit',
  'gate-argument',
  'provider-replace-in-update',
  'provider-own-delete',
];

export interface Site {
  readonly shape: Shape;
  readonly key: string;
  readonly at: string;
}

interface ExceptionBase {
  readonly shape: Shape;
  readonly key: string;
  readonly count: number;
}

export interface EarlyDeleteException extends ExceptionBase {
  readonly kind: 'early-delete';
  readonly cannotDefer: string;
  readonly rollbackReports: string;
}

export interface ClassifiedSite extends ExceptionBase {
  readonly kind:
    | 'cleanup-phase'
    | 'not-a-replacement'
    | 'outside-a-deploy'
    | 'caller-decided';
  readonly reason: string;
}

export type Exception = EarlyDeleteException | ClassifiedSite;

const ROLLBACK_LOSS_DURING_DEPLOY =
  "the reversal re-creates it, and `earlyDeletedOld` answers 'during-deploy': the rollback output and the `cdkd rollback` plan say it gets back only its recorded properties (#6728)";
const ROLLBACK_LOSS_BEFORE_CREATE =
  "journals `oldDeletedBeforeCreate`, so `earlyDeletedOld` answers 'before-create': the rollback output and the `cdkd rollback` plan say the re-created resource gets back only its recorded properties (#6728)";

const DELETE_REPLACED = 'src/deployment/deploy-engine/replacement/delete-replaced.ts';
const GATE_FUNCTION = 'deleteReplacedAfterCreate';
const DEFERRAL_FUNCTION = 'deferToCleanupPhase';

export const EXCEPTIONS: readonly Exception[] = [
  {
    shape: 'provider-delete-call',
    key: `${DELETE_REPLACED}:${GATE_FUNCTION}`,
    count: 1,
    kind: 'cleanup-phase',
    reason:
      'the delete the deferral sends; reached inline only through the deferral-exit rows below',
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/superseded-resources.ts:deleteSupersededEntry',
    count: 1,
    kind: 'cleanup-phase',
    reason:
      "an earlier deploy's recorded superseded resource, retried at this deploy's cleanup (superseded-retry.ts) or by `cdkd destroy`",
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/same-id-holder.ts:leavingSharedIds',
    count: 1,
    kind: 'caller-decided',
    reason:
      'sends the delete its caller asked for unless another record names the resource; every caller spells `leavingSharedIds(...).delete(...)`, a provider delete site of its own here',
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/deploy-engine/delete.ts:provisionDelete',
    count: 1,
    kind: 'not-a-replacement',
    reason: 'the template DELETE of a resource the template no longer declares',
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/deploy-engine/replacement/delete-first.ts:replaceDeleteFirstAndRecreate',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      "opt-in `--replace`: a custom-named resource whose create-first collided on its name, or whose name-idempotent create handed back the old copy; only the old copy can release the name, and the user asked for delete-first. Also every replacement of a `replacesDeleteFirst` type (a gateway attachment, a subnet route table association, #6958): AWS refuses the new link while the old one holds it, and CloudFormation deletes it first too; and a create-first that collided on a type whose registry schema states `delete_then_create` (#9704), CloudFormation's order",
    rollbackReports: ROLLBACK_LOSS_BEFORE_CREATE,
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/deploy-engine/update-replace/recreate.ts:recreateDestroyThenCreate',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      'opt-in `--recreate-via-cc-api` / `--recreate-via-sdk-provider`: the user asked to destroy the resource and create it again',
    rollbackReports: ROLLBACK_LOSS_BEFORE_CREATE,
  },
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/deploy-engine/update-in-place/replace-fallback.ts:replaceFallbackFor',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      'AWS or Cloud Control refused an UPDATE as unsupported on a type whose name cannot change: only the old copy can hold the name, so it goes first (a `STATEFUL_TYPES` type also needs `--force-stateful-recreation`)',
    rollbackReports: ROLLBACK_LOSS_BEFORE_CREATE,
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:${GATE_FUNCTION}: !isRetry`,
    count: 1,
    kind: 'caller-decided',
    reason: 'the cleanup pass re-entering the delete it deferred (gate-argument rows)',
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:${GATE_FUNCTION}: !newHoldsOldIdAndType`,
    count: 1,
    kind: 'caller-decided',
    reason: 'a new resource holding the old id and type (gate-argument rows)',
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:${DEFERRAL_FUNCTION}: run.deferredReplacedDeletes === undefined`,
    count: 1,
    kind: 'outside-a-deploy',
    reason:
      "the map exists only while `executeDeployment` runs the DAG (execute.ts) and is cleared as the cleanup phase starts: a call without it has no cleanup phase to wait for",
  },
  {
    shape: 'deferral-exit',
    key:
      `${DELETE_REPLACED}:${DEFERRAL_FUNCTION}: updateReplacePolicy === 'Snapshot' && ` +
      'deps.options.skipFinalSnapshot !== true && ' +
      '!ATOMIC_FINAL_SNAPSHOT_TYPES.has(oldResource.resourceType) && ' +
      '!owesPreDeleteSnapshot(oldResource.resourceType, context.finalSnapshotIdentifier)',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      '`UpdateReplacePolicy: Snapshot` whose final snapshot a caller already took (no owed mark): a later delete would let writes reach the old copy after its snapshot. No deploy caller reaches it today (both create-first callers hand over the owed mark, `prepareCreateFirstFinalSnapshot`); listed so a caller that does is reviewed',
    rollbackReports: `${ROLLBACK_LOSS_DURING_DEPLOY}; the data is in the final snapshot`,
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:${DEFERRAL_FUNCTION}: isInlinePolicyType(oldResource.resourceType)`,
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      'an IAM inline policy (#6445, maintainer decision): both policies attached until the cleanup phase would grant the union of their permissions',
    rollbackReports:
      'nothing lost: the journal re-creates the policy document whole, so `earlyDeletedOld` exempts the type',
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:${DEFERRAL_FUNCTION}: return deleteNeedsThisRunsNoEchoValues(oldResource, context.noEchoDeleteValues)`,
    count: 1,
    kind: 'outside-a-deploy',
    reason:
      'false only when the old record was not recorded as superseded and its delete reads no NoEcho value: with the map set, `supersededHost` is set too (execute.ts), an inline policy returned above and a held id returned true, so only a caller without a deploy reaches it',
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:recordSupersededForDeferral: host === undefined`,
    count: 1,
    kind: 'outside-a-deploy',
    reason: '`executeDeployment` sets `supersededHost` together with the deferral map (execute.ts)',
  },
  {
    shape: 'deferral-exit',
    key:
      `${DELETE_REPLACED}:recordSupersededForDeferral: !canRecordSuperseded(oldResource, { ` +
      'noEchoDeleteValues: context.noEchoDeleteValues, inlinePolicyClaimed: context.inlinePolicyClaimed, })',
    count: 1,
    kind: 'caller-decided',
    reason: 'decided by the `canRecordSuperseded` exits listed below',
  },
  {
    shape: 'deferral-exit',
    key: `${DELETE_REPLACED}:recordSupersededForDeferral: oldCopyNamedByAnotherRecord(deps, logicalId, oldResource)`,
    count: 1,
    kind: 'cleanup-phase',
    reason:
      '`deferToCleanupPhase` returns true for a held id (#6712, #9244): a copy another record of its type names waits in memory only',
  },
  {
    shape: 'deferral-exit',
    key: 'src/deployment/superseded-resources.ts:canRecordSuperseded: deleteNeedsThisRunsNoEchoValues(record, deleteContext.noEchoDeleteValues)',
    count: 1,
    kind: 'cleanup-phase',
    reason:
      "`deferToCleanupPhase`'s final return answers true for the same predicate: the delete waits in memory only (#6445)",
  },
  {
    shape: 'deferral-exit',
    key: 'src/deployment/superseded-resources.ts:canRecordSuperseded: deleteContext.inlinePolicyClaimed !== undefined',
    count: 1,
    kind: 'cleanup-phase',
    reason:
      "only the failed-first-attempt recording passes a claim (`deferToCleanupPhase` passes undefined): that delete was already sent and failed, and its entry is queued for the cleanup-phase retry",
  },
  {
    shape: 'deferral-exit',
    key: 'src/deployment/superseded-resources.ts:canRecordSuperseded: return !INLINE_POLICY_TYPES.has(record.resourceType)',
    count: 1,
    kind: 'caller-decided',
    reason:
      "false only for an IAM inline policy, which `deferToCleanupPhase` deletes inline before recording (its `isInlinePolicyType` row)",
  },
  {
    shape: 'gate-argument',
    key: `${DELETE_REPLACED}:${GATE_FUNCTION}:isRetry`,
    count: 2,
    kind: 'cleanup-phase',
    reason:
      "the `retry` closures of the two deferred entries (cleanup phase and failed-first-attempt), which only `retryDeferredReplacedDeletes` runs",
  },
  {
    shape: 'gate-argument',
    key: 'src/deployment/deploy-engine/replacement/cleanup-old-id.ts:deleteOldIdAfterDeploy:isRetry',
    count: 1,
    kind: 'cleanup-phase',
    reason:
      "`send(true)` only from the deferred entry's `retry`; `send(false)` only when no deferral map exists",
  },
  {
    shape: 'gate-argument',
    key: 'src/deployment/deploy-engine/replacement/create-first.ts:createFirstThenDeleteOld:newHoldsOldIdAndType',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      "the new resource has the old one's physical id AND type (a Glue table moved to another database keeps its id): a deferred delete, or the rollback's survivor read, would address the new resource",
    rollbackReports: ROLLBACK_LOSS_DURING_DEPLOY,
  },
  {
    shape: 'gate-argument',
    key: 'src/deployment/deploy-engine/update-replace/create-first.ts:replaceCreateFirst:newHoldsOldIdAndType',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      "the new resource has the old one's physical id AND type: a deferred delete, or the rollback's survivor read, would address the new resource",
    rollbackReports: ROLLBACK_LOSS_DURING_DEPLOY,
  },
  {
    shape: 'provider-replace-in-update',
    key: 'AWS::SNS::Subscription src/provisioning/providers/sns-subscription-provider.ts:replace',
    count: 2,
    kind: 'early-delete',
    cannotDefer:
      'SNS keys a subscription on (topic, protocol, endpoint) and `Subscribe` on a live one returns the existing ARN, so a create-first would hand back the old subscription',
    rollbackReports: `${ROLLBACK_LOSS_DURING_DEPLOY}; messages published between the delete and the create are not delivered`,
  },
  {
    shape: 'provider-replace-in-update',
    key: 'AWS::Route53::RecordSet src/provisioning/providers/route53/record-set.ts:updateRecordSet',
    count: 1,
    kind: 'early-delete',
    cannotDefer:
      'Route 53 keys a record on its name, type and set identifier: the provider swaps the old record for the new one in ONE atomic change batch, so the two never coexist and the name never stops resolving',
    rollbackReports:
      "nothing lost: a record set holds nothing beyond its recorded properties. A Name or Type change gets a new id, so the reversal re-creates it and `earlyDeletedOld` answers 'during-deploy' (#6728); a SetIdentifier-only change keeps the id and is reverted in place",
  },
  {
    shape: 'provider-replace-in-update',
    key: 'AWS::EC2::SecurityGroupIngress src/provisioning/providers/ec2/sg-ingress-update.ts:updateSecurityGroupIngress',
    count: 2,
    kind: 'early-delete',
    cannotDefer:
      'a `Description` change revokes and re-authorizes the rule only when AWS no longer has it or the recorded description is redacted (#6514); EC2 keys a rule on its whole tuple, so the new one cannot be added while the old is present',
    rollbackReports:
      'nothing lost: the rule keeps its composite id (group|protocol|ports), so the rollback reverts it in place to its recorded properties, and a rule holds nothing beyond them',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/providers/rds-parameter-group-provider.ts:create',
    count: 1,
    kind: 'not-a-replacement',
    reason: 'deletes only the new group returned by a successful create if applying its settings fails (#8291)',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/providers/acm-certificate/update.ts:update',
    count: 1,
    kind: 'outside-a-deploy',
    reason:
      'the AWS::CertificateManager::Certificate replace branch runs only for a change the diff answers as a replacement (provider-replace-branches), which the engine carries out create-first with the delete deferred; only a rollback or revert replay reaches it',
  },
  ...(
    [
      ['iam-managed-policy/update.ts', 'AWS::IAM::ManagedPolicy'],
      ['iam-role/update.ts', 'AWS::IAM::Role'],
    ] as const
  ).map(
    ([path, type]): Exception => ({
      shape: 'provider-own-delete',
      key: `src/provisioning/providers/${path}:update`,
      count: 1,
      kind: 'outside-a-deploy',
      reason: `the ${type} replace branch runs for a name change. A template change of the name is the engine's create-first replacement; a name the run's prefix naming moves is too, wherever the deploy updates the row: the diff marks it (\`markPrefixRenames\`), and \`routeUnplannedPrefixRename\` replaces any other update that would reach this branch on the SDK route, a NoEcho value that moved, a reader promoted mid-deploy or a Cloud Control record returning to its SDK provider (go-to-k/cdkd#7324). The stack name keys the state, so the prefix setting is the one run input that moves a declared name; a provider derivation change itself (sanitizing, truncation) would land here and must route the same way. Otherwise only a rollback or revert replay reaches it`,
    })
  ),
  {
    shape: 'provider-delete-call',
    key: 'src/deployment/deploy-engine/update-replace/create-first.ts:retireCreatedAnother',
    count: 1,
    kind: 'not-a-replacement',
    reason:
      'deletes what a refused create-first attempt just made, proven new by its AWS-minted id (go-to-k/cdkd#7084), not a replaced old copy',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/cloud-control/create.ts:deleteRemnantOnceSettled',
    count: 1,
    kind: 'not-a-replacement',
    reason:
      'deletes the resource a failed create just made (cleanupFailedCreateRemnant, re-sent while it settles: go-to-k/cdkd#8063), not a replaced one',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/cloud-control/copied-nested-tags.ts:failCopiedTagReconcile',
    count: 1,
    kind: 'not-a-replacement',
    reason:
      'deletes the resource a Cloud Control create just made when removing the nested tags AWS copied onto it fails (go-to-k/cdkd#7969), not a replaced one',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/providers/lambda-web-function-revision-provider.ts:create',
    count: 1,
    kind: 'not-a-replacement',
    reason: 'deletes the revision a failed create just made (#4945), not a replaced one',
  },
  {
    shape: 'provider-own-delete',
    key: 'src/provisioning/providers/firehose/create.ts:removeRefusedStream',
    count: 1,
    kind: 'not-a-replacement',
    reason:
      'deletes the CREATING_FAILED stream a create refused over its KMS key just made (#9888); a taken name is refused before the key is checked',
  },
];

const printer = ts.createPrinter({ removeComments: true });

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function normalized(node: ts.Node, source: ts.SourceFile): string {
  return printer
    .printNode(ts.EmitHint.Unspecified, node, source)
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .trim();
}

function nameOf(node: ts.Node): string | undefined {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node)) &&
    node.name !== undefined
  ) {
    return node.name.getText();
  }
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return node.name.getText();
  }
  return undefined;
}

export function enclosingFunction(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    const name = nameOf(at);
    if (name !== undefined) return name;
    if (
      (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
      ts.isVariableDeclaration(at.parent) &&
      ts.isIdentifier(at.parent.name) &&
      ts.isVariableDeclarationList(at.parent.parent) &&
      ts.isVariableStatement(at.parent.parent.parent) &&
      ts.isSourceFile(at.parent.parent.parent.parent)
    ) {
      return at.parent.name.text;
    }
  }
  return '<module>';
}

function lineOf(node: ts.Node, source: ts.SourceFile): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function findFunction(source: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  let found: ts.FunctionDeclaration | undefined;
  walk(source, (n) => {
    if (found === undefined && ts.isFunctionDeclaration(n) && n.name?.text === name) found = n;
  });
  return found;
}

function unwrapParens(node: ts.Expression): ts.Expression {
  let at = node;
  while (ts.isParenthesizedExpression(at)) at = at.expression;
  return at;
}

function andOperands(node: ts.Expression): ts.Expression[] {
  const at = unwrapParens(node);
  if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return [...andOperands(at.left), ...andOperands(at.right)];
  }
  return [at];
}

function callsNamed(node: ts.Node, name: string): boolean {
  let hit = false;
  walk(node, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) hit = true;
  });
  return hit;
}

export function isEngineScanned(file: string): boolean {
  return (
    file.startsWith('src/deployment/') &&
    !file.startsWith('src/deployment/rollback-executor/') &&
    !file.startsWith('src/deployment/deploy-engine/rollback/')
  );
}

export function scanProviderDeleteCalls(file: string, text: string): Site[] {
  const source = parse(file, text);
  const sites: Site[] = [];
  walk(source, (n) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'delete' &&
      n.arguments.length >= 3
    ) {
      sites.push({
        shape: 'provider-delete-call',
        key: `${file}:${enclosingFunction(n)}`,
        at: `${file}:${lineOf(n, source)}`,
      });
    }
  });
  return sites;
}

export interface GateScan {
  readonly sites: Site[];
  readonly callerParams: ReadonlyMap<string, number>;
}

export function scanDeferralGate(file: string, text: string): GateScan {
  const source = parse(file, text);
  const gate = findFunction(source, GATE_FUNCTION);
  if (gate?.body === undefined) {
    throw new Error(`${file}: no function ${GATE_FUNCTION}: the deferral gate moved; update this check`);
  }
  const deferral = findFunction(source, DEFERRAL_FUNCTION);
  if (deferral?.body === undefined) {
    throw new Error(`${file}: no function ${DEFERRAL_FUNCTION}: the deferral moved; update this check`);
  }
  const sites: Site[] = [];
  const callerParams = new Map<string, number>();
  const params = gate.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ''));
  let gates = 0;
  walk(gate.body, (n) => {
    if (!ts.isIfStatement(n) || !callsNamed(n.expression, DEFERRAL_FUNCTION)) return;
    gates++;
    for (const operand of andOperands(n.expression)) {
      if (ts.isCallExpression(operand) && ts.isIdentifier(operand.expression) && operand.expression.text === DEFERRAL_FUNCTION) {
        continue;
      }
      if (
        ts.isPrefixUnaryExpression(operand) &&
        operand.operator === ts.SyntaxKind.ExclamationToken &&
        ts.isIdentifier(operand.operand) &&
        params.includes(operand.operand.text)
      ) {
        callerParams.set(operand.operand.text, params.indexOf(operand.operand.text));
      }
      sites.push({
        shape: 'deferral-exit',
        key: `${file}:${GATE_FUNCTION}: ${normalized(operand, source)}`,
        at: `${file}:${lineOf(operand, source)}`,
      });
    }
  });
  if (gates !== 1) {
    throw new Error(
      `${file}: ${GATE_FUNCTION} has ${gates} \`if\` guarding ${DEFERRAL_FUNCTION}(...), expected 1: update this check`
    );
  }
  sites.push(...exitsOf(file, source, deferral, DEFERRAL_FUNCTION));
  return { sites, callerParams };
}

function exitsOf(file: string, source: ts.SourceFile, fn: ts.FunctionDeclaration, name: string): Site[] {
  const sites: Site[] = [];
  const push = (label: string, node: ts.Node): void => {
    sites.push({ shape: 'deferral-exit', key: `${file}:${name}: ${label}`, at: `${file}:${lineOf(node, source)}` });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) {
      const value = n.expression;
      if (value === undefined || value.kind !== ts.SyntaxKind.TrueKeyword) {
        const guard =
          value === undefined || value.kind === ts.SyntaxKind.FalseKeyword ? enclosingIfCondition(n) : undefined;
        if (guard !== undefined) {
          for (const operand of orOperands(guard)) push(normalized(operand, source), operand);
        } else {
          push(`return ${value === undefined ? '' : normalized(value, source)}`.trim(), n);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body !== undefined) ts.forEachChild(fn.body, visit);
  return sites;
}

function orOperands(node: ts.Expression): ts.Expression[] {
  const at = unwrapParens(node);
  if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return [...orOperands(at.left), ...orOperands(at.right)];
  }
  return [at];
}

export const RECORDABILITY_FUNCTIONS: readonly { file: string; name: string }[] = [
  { file: DELETE_REPLACED, name: 'recordSupersededForDeferral' },
  { file: 'src/deployment/superseded-resources.ts', name: 'canRecordSuperseded' },
];

/** Pinned: a type added to `INLINE_POLICY_TYPES` would delete inline through its listed exception. */
export const INLINE_POLICY_TYPES_REVIEWED: readonly string[] = [
  'AWS::IAM::GroupPolicy',
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::UserPolicy',
];

export function inlinePolicyTypesOf(text: string): string[] | undefined {
  const source = parse('superseded-resources.ts', text);
  let found: string[] | undefined;
  walk(source, (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || n.name.text !== 'INLINE_POLICY_TYPES') return;
    const types: string[] = [];
    walk(n, (m) => {
      if (ts.isStringLiteral(m)) types.push(m.text);
    });
    found = types.sort();
  });
  return found;
}

export function scanRecordability(file: string, text: string, name: string): Site[] {
  const source = parse(file, text);
  const fn = findFunction(source, name);
  if (fn?.body === undefined) {
    throw new Error(`${file}: no function ${name}: the deferral's recording moved; update this check`);
  }
  return exitsOf(file, source, fn, name);
}

function enclosingIfCondition(stmt: ts.Statement): ts.Expression | undefined {
  let at: ts.Node = stmt;
  if (ts.isBlock(at.parent) && at.parent.statements.length === 1) at = at.parent;
  return ts.isIfStatement(at.parent) && at.parent.thenStatement === at ? at.parent.expression : undefined;
}

export function scanGateArguments(
  file: string,
  text: string,
  callerParams: ReadonlyMap<string, number>
): Site[] {
  if (!text.includes(GATE_FUNCTION)) return [];
  const source = parse(file, text);
  const sites: Site[] = [];
  walk(source, (n) => {
    if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression) || n.expression.text !== GATE_FUNCTION) {
      return;
    }
    for (const [param, index] of callerParams) {
      const arg = n.arguments[index];
      if (arg === undefined || arg.kind === ts.SyntaxKind.FalseKeyword) continue;
      sites.push({
        shape: 'gate-argument',
        key: `${file}:${enclosingFunction(n)}:${param}`,
        at: `${file}:${lineOf(arg, source)}`,
      });
    }
  });
  return sites;
}

export function deployReaches(row: SiteRow): boolean {
  if (row.status !== 'ok') return true;
  return row.triggers.some(
    (t) => t.verdict === 'provider-marked' || t.verdict === 'exempt' || t.verdict === 'gap'
  );
}

export function scanProviderReplaceSites(rows: readonly SiteRow[]): Site[] {
  return rows.filter(deployReaches).map((row) => ({
    shape: 'provider-replace-in-update' as const,
    key: `${row.resourceType} ${row.file}:${row.function}`,
    at: `${row.file} (${row.key})`,
  }));
}

export function scanProviderOwnDeletes(
  file: string,
  text: string,
  replaceFunctions: ReadonlySet<string>
): { sites: Site[]; calls: number } {
  if (!text.includes('this.delete(')) return { sites: [], calls: 0 };
  const source = parse(file, text);
  const sites: Site[] = [];
  let calls = 0;
  walk(source, (n) => {
    if (
      !ts.isCallExpression(n) ||
      !ts.isPropertyAccessExpression(n.expression) ||
      n.expression.expression.kind !== ts.SyntaxKind.ThisKeyword ||
      n.expression.name.text !== 'delete'
    ) {
      return;
    }
    calls++;
    const fn = enclosingFunction(n);
    if (fn === 'delete' || replaceFunctions.has(`${file}:${fn}`)) return;
    sites.push({ shape: 'provider-own-delete', key: `${file}:${fn}`, at: `${file}:${lineOf(n, source)}` });
  });
  return { sites, calls };
}

export function audit(sites: readonly Site[], exceptions: readonly Exception[] = EXCEPTIONS): string[] {
  const failures: string[] = [];
  const found = new Map<string, Site[]>();
  for (const site of sites) {
    const id = `${site.shape} ${site.key}`;
    found.set(id, [...(found.get(id) ?? []), site]);
  }
  const listed = new Set<string>();
  for (const entry of exceptions) {
    const id = `${entry.shape} ${entry.key}`;
    if (listed.has(id)) failures.push(`duplicate exception: ${id}`);
    listed.add(id);
    if (entry.kind === 'early-delete') {
      if (entry.cannotDefer.trim() === '' || entry.rollbackReports.trim() === '') {
        failures.push(`exception ${id} must name why it cannot defer AND how the rollback reports the loss`);
      }
    } else if (entry.reason.trim() === '') {
      failures.push(`exception ${id} must give its reason`);
    }
    const at = found.get(id);
    if (at === undefined) {
      failures.push(`stale exception (no such site any more; remove or re-key it): ${id}`);
    } else if (at.length !== entry.count) {
      failures.push(
        `${id}: ${at.length} site(s), the exception lists ${entry.count} — a new one is unreviewed (${at.map((s) => s.at).join(', ')})`
      );
    }
  }
  for (const [id, at] of found) {
    if (listed.has(id)) continue;
    failures.push(
      `unreviewed early delete of a replaced resource's old copy: ${id} at ${at.map((s) => s.at).join(', ')}. ` +
        'Queue it on the cleanup-phase deferral (`deferToCleanupPhase`), or add a reviewed EXCEPTIONS entry ' +
        'naming why it cannot defer and how the rollback reports the loss'
    );
  }
  return failures;
}

export const FLOORS: Readonly<Record<Shape, number>> = {
  'provider-delete-call': 6,
  'deferral-exit': 12,
  'gate-argument': 5,
  'provider-replace-in-update': 5,
  'provider-own-delete': 6,
};

export const INPUT_FLOORS = { replaceRows: 15, ownDeleteCalls: 6 } as const;

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...listTs(path));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

export interface TreeScan {
  readonly sites: Site[];
  readonly replaceRows: number;
  readonly ownDeleteCalls: number;
}

export function scanTree(
  root: string = REPO_ROOT,
  rows?: readonly SiteRow[],
  load: () => LoadedReport = loadReport
): TreeScan {
  const rel = (path: string): string => relative(root, path).split(sep).join('/');
  const files = listTs(join(root, 'src')).map((path) => ({ file: rel(path), text: readFileSync(path, 'utf8') }));
  const sites: Site[] = [];
  const gateFile = files.find((f) => f.file === DELETE_REPLACED);
  if (gateFile === undefined) throw new Error(`${DELETE_REPLACED} is missing: update this check`);
  const gate = scanDeferralGate(gateFile.file, gateFile.text);
  sites.push(...gate.sites);
  for (const { file, name } of RECORDABILITY_FUNCTIONS) {
    const at = files.find((f) => f.file === file);
    if (at === undefined) throw new Error(`${file} is missing: update this check`);
    sites.push(...scanRecordability(file, at.text, name));
  }
  const supersededFile = files.find((f) => f.file === 'src/deployment/superseded-resources.ts');
  const inlineTypes = supersededFile && inlinePolicyTypesOf(supersededFile.text);
  if (JSON.stringify(inlineTypes) !== JSON.stringify(INLINE_POLICY_TYPES_REVIEWED)) {
    throw new Error(
      `INLINE_POLICY_TYPES in superseded-resources.ts is ${JSON.stringify(inlineTypes)}, the reviewed inline-policy exception covers ${JSON.stringify(INLINE_POLICY_TYPES_REVIEWED)}: a type added there deletes its replaced copy inline (#6445)`
    );
  }
  let replaceRows = rows;
  if (replaceRows === undefined) {
    const loaded = load();
    if (loaded.unresolved.length > 0) {
      throw new Error(`the replace-branch walk could not resolve: ${loaded.unresolved.join(', ')}`);
    }
    replaceRows = loaded.report.sites;
  }
  sites.push(...scanProviderReplaceSites(replaceRows));
  // Only REACHED rows are covered by that shape; any other delete must surface as an own-delete
  // site.
  const replaceFunctions = new Set(
    replaceRows.filter(deployReaches).map((r) => `${r.file}:${r.function}`)
  );
  let ownDeleteCalls = 0;
  for (const { file, text } of files) {
    if (isEngineScanned(file)) sites.push(...scanProviderDeleteCalls(file, text));
    sites.push(...scanGateArguments(file, text, gate.callerParams));
    if (file.startsWith('src/provisioning/')) {
      const own = scanProviderOwnDeletes(file, text, replaceFunctions);
      sites.push(...own.sites);
      ownDeleteCalls += own.calls;
    }
  }
  return { sites, replaceRows: replaceRows.length, ownDeleteCalls };
}

export function floorFailures(scan: TreeScan): string[] {
  const failures: string[] = [];
  for (const shape of SHAPES) {
    const n = scan.sites.filter((s) => s.shape === shape).length;
    if (n < FLOORS[shape]) failures.push(`floor: ${n} ${shape} site(s), expected >= ${FLOORS[shape]}: the scan stopped seeing them`);
  }
  if (scan.replaceRows < INPUT_FLOORS.replaceRows) {
    failures.push(`floor: ${scan.replaceRows} replace-branch rows read, expected >= ${INPUT_FLOORS.replaceRows}`);
  }
  if (scan.ownDeleteCalls < INPUT_FLOORS.ownDeleteCalls) {
    failures.push(`floor: ${scan.ownDeleteCalls} this.delete( calls seen, expected >= ${INPUT_FLOORS.ownDeleteCalls}`);
  }
  return failures;
}

function main(): number {
  let scan: TreeScan;
  try {
    scan = scanTree();
  } catch (error) {
    process.stderr.write(`replaced-delete-deferral check FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const failures = [...floorFailures(scan), ...audit(scan.sites)];
  if (failures.length > 0) {
    process.stderr.write(`replaced-delete-deferral check FAILED (${failures.length}):\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    return 1;
  }
  const counts = SHAPES.map((s) => `${scan.sites.filter((x) => x.shape === s).length} ${s}`).join(', ');
  const early = EXCEPTIONS.filter((e) => e.kind === 'early-delete').length;
  process.stdout.write(
    `replaced-delete-deferral check passed: ${counts}; ${early} reviewed early-delete exception(s)\n`
  );
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = main();
