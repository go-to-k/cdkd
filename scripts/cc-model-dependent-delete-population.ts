/**
 * go-to-k/cdkd#8172: the Cloud Control types whose DELETE handler may read
 * the previous resource model, which `DeleteResource` never sends, read off the delete handler's declared IAM actions
 * (`tests/fixtures/cfn-delete-handler-actions.json`, captured from AWS's
 * public schema bundle by `gen-ref-segment-coverage.ts --refresh-identifiers`):
 *
 * every delete that is not a single pure removal: one removing nothing, one
 * that detaches or writes beside its removal, or one sending several removals
 * ({@link ModelDependentShape}).
 *
 * Every action is classified through {@link VERB_ROLES}, a table of EVERY verb
 * the capture holds (go-to-k/cdkd#8241): a verb missing from it classifies as
 * a write, so an unknown verb puts its type in the population instead of
 * leaving it out, and the population test fails until the verb is reviewed.
 *
 * A type registered to an SDK provider is kept: a record of it is routed
 * through Cloud Control when its template sets an SDK-unwired property
 * (#614), and is then deleted through `DeleteResource` too. Every type of the population needs a verdict: a
 * `MODEL_DEPENDENT_DELETES` row (`src/provisioning/cloud-control/model-dependent-deletes.ts`)
 * or a line in `scripts/cc-model-dependent-delete-unreviewed-baseline.txt`,
 * which only shrinks (a measured type leaves it).
 */

/**
 * What one delete-handler action does to the model's resource:
 *
 * - `read`: reads only.
 * - `side`: acts on something the handler owns or derives itself, never a model member: key use
 *   and grants, tagging, role passing and service-linked roles, permission-only actions.
 * - `removal`: removes something (the resource, or a child of it).
 * - `detach`: detaches something from the resource.
 * - `write`: writes a value, or anything else (the fail-closed default).
 */
export type ActionRole = 'read' | 'side' | 'removal' | 'detach' | 'write';

/**
 * The role of every verb the capture holds, keyed by the lower-cased leading word of the action
 * after an optional `Batch` / `Admin` (`apigateway:DELETE` → `delete`,
 * `cognito-idp:AdminDeleteUser` → `delete`). The population test fails on a verb missing here.
 */
export const VERB_ROLES: Readonly<Record<string, ActionRole>> = {
  // read
  get: 'read',
  describe: 'read',
  list: 'read',
  search: 'read',
  select: 'read',
  query: 'read',
  check: 'read', // ds:CheckStabilizationForDelete
  does: 'read', // s3:DoesObjectExist
  domain: 'read', // sdb:DomainMetadata
  // side
  decrypt: 'side',
  encrypt: 'side',
  generate: 'side', // kms:GenerateDataKey*
  re: 'side', // kms:ReEncrypt*
  sign: 'side', // kms:Sign
  retire: 'side', // kms:RetireGrant
  pass: 'side', // iam:PassRole, cleanrooms:PassMembership
  assume: 'side', // sts:AssumeRole
  tag: 'side',
  untag: 'side',
  connect: 'side', // kafka-cluster:Connect (data-plane access)
  api: 'side', // aoss:APIAccessAll (data-plane access)
  allow: 'side', // vpce:AllowMultiRegion (permission-only)
  // removal
  delete: 'removal',
  remove: 'removal',
  drop: 'removal',
  terminate: 'removal',
  deregister: 'removal',
  un: 'removal', // appflow:UnRegisterConnector, resource-groups:UnGroupResources
  release: 'removal',
  cancel: 'removal',
  close: 'removal',
  archive: 'removal',
  deprovision: 'removal',
  unsubscribe: 'removal',
  reset: 'removal', // ssm:ResetServiceSetting: a reset-to-default delete
  schedule: 'removal', // kms:ScheduleKeyDeletion
  end: 'removal', // bedrock:EndSession
  // detach
  deactivate: 'detach',
  disassociate: 'detach',
  dissociate: 'detach', // s3:DissociateAccessGrantsIdentityCenter
  detach: 'detach',
  disable: 'detach',
  revoke: 'detach',
  reject: 'detach',
  stop: 'detach',
  // write
  '*': 'write',
  accept: 'write',
  add: 'write',
  allocate: 'write',
  associate: 'write',
  attach: 'write',
  authorize: 'write',
  change: 'write',
  create: 'write',
  deprecate: 'write',
  enable: 'write',
  exit: 'write',
  gateway: 'write', // bedrock-agentcore:Gateway{Associate,Disassociate}WebACL
  issue: 'write',
  manage: 'write',
  modify: 'write',
  patch: 'write',
  post: 'write',
  promote: 'write',
  publish: 'write',
  put: 'write',
  register: 'write',
  replace: 'write',
  replicate: 'write',
  resume: 'write',
  rollback: 'write',
  set: 'write',
  start: 'write', // a `*Deletion` start is a removal: see actionRole
  subscribe: 'write',
  unauthorize: 'write', // ds:UnauthorizeApplication
  update: 'write',
  use: 'write',
};

/**
 * Actions whose role is not their verb's: grants, tags and service-linked roles the handler
 * manages itself. `kms:RevokeGrant` stays a detach: which grant it revokes may come from the model.
 */
const SIDE_ACTION =
  /^(?:CreateGrant|CreateServiceLinkedRole|CreateTags|AddTags\w*|DeleteTags\w*|RemoveTags\w*|Delete\w*Tagging|TagGetWebIdentityToken)$/i;

/**
 * A service-linked role the handler deletes once nothing uses it. It is a removal (it is
 * `AWS::IAM::ServiceLinkedRole`'s own delete), but beside another removal it does not make the
 * delete a `multi-removal`: the role is the service's, never a model member.
 */
const SERVICE_LINKED_ROLE_DELETE = 'iam:deleteservicelinkedrole';

/** A well-formed IAM action: `service:Action`, or a `*` wildcard on either side of the name. */
export const IAM_ACTION = /^[A-Za-z0-9-]+:(?:\*|[A-Za-z][A-Za-z0-9]*\*?)$/;

/** The leading verb of an action name, lower-cased, after an optional `Batch` / `Admin`. */
export function actionVerb(name: string): string {
  const rest = name.replace(/^(?:Batch|Admin)(?=[A-Z])/, '');
  const m = /^[A-Z]+(?![a-z])|^[A-Za-z][a-z]*|^\*/.exec(rest);
  return (m?.[0] ?? rest).toLowerCase();
}

/** The role of one action name (the part after `service:`). An unknown verb is a write. */
export function actionRole(name: string): ActionRole {
  if (SIDE_ACTION.test(name)) return 'side';
  if (/^Start\w*Deletion$/i.test(name)) return 'removal'; // mpa:StartActiveApprovalTeamDeletion
  return VERB_ROLES[actionVerb(name)] ?? 'write';
}

/**
 * - `no-removal`: no action removes anything; the handler writes a value or detaches, and what
 *   it writes or detaches can come from the model (`AWS::CloudFormation::HookTypeConfig`,
 *   measured: NPE without it).
 * - `detach-first`: a removal beside a detach (`AWS::IAM::VirtualMFADevice`, measured: 409 in
 *   use without the model's `Users`).
 * - `write-first`: a removal beside a write (`batch:UpdateJobQueue` + `batch:DeleteJobQueue`).
 * - `multi-removal`: several distinct removals and nothing else; which children the handler
 *   removes before the resource can come from the model (`iam:RemoveRoleFromInstanceProfile`
 *   beside `iam:DeleteInstanceProfile`).
 *
 * Only a delete sending one removal (plus reads and side calls) is outside: it acts on the
 * identifier.
 */
export type ModelDependentShape = 'no-removal' | 'detach-first' | 'write-first' | 'multi-removal';

/** The shape of a delete handler's declared actions, or `undefined` when it is outside the population. */
export function deleteShape(actions: readonly string[]): ModelDependentShape | undefined {
  // Keyed by the whole lower-cased `service:Action`: two services' `DeleteApplication` are two
  // removals. An action that is not `service:Action` reads as a write (fail closed).
  const parsed = actions.map((a) =>
    typeof a === 'string' && IAM_ACTION.test(a)
      ? { key: a.toLowerCase(), role: actionRole(a.slice(a.indexOf(':') + 1)) }
      : { key: String(a), role: 'write' as const }
  );
  const roles = parsed.map((p) => p.role);
  const removals = new Set(parsed.filter((p) => p.role === 'removal').map((p) => p.key));
  if (removals.size === 0) return 'no-removal';
  if (roles.includes('detach')) return 'detach-first';
  if (roles.includes('write')) return 'write-first';
  if (removals.size > 1) {
    removals.delete(SERVICE_LINKED_ROLE_DELETE);
    if (removals.size > 1) return 'multi-removal';
  }
  return undefined;
}

/** The parsed `deleteActions` map of the capture. Throws on an empty capture. */
export function deleteActionsOf(deleteActionsJson: string): Record<string, unknown> {
  const parsed = JSON.parse(deleteActionsJson) as { deleteActions?: Record<string, unknown> };
  const all = parsed.deleteActions;
  if (all === undefined || Object.keys(all).length === 0) {
    throw new Error('cfn-delete-handler-actions.json lists no deleteActions');
  }
  return all;
}

/**
 * Every type of the capture whose delete handler has a
 * {@link deleteShape}, sorted. Throws on an empty capture: a population read
 * from nothing would pass every check.
 */
export function modelDependentDeletePopulation(
  deleteActionsJson: string
): Map<string, ModelDependentShape> {
  const all = deleteActionsOf(deleteActionsJson);
  const out = new Map<string, ModelDependentShape>();
  for (const type of Object.keys(all).sort()) {
    const actions = all[type];
    const shape = deleteShape(Array.isArray(actions) ? (actions as string[]) : []);
    if (shape !== undefined) out.set(type, shape);
  }
  return out;
}

/**
 * Every verb of the capture that {@link VERB_ROLES} does not classify, sorted, plus each action
 * {@link deleteShape} cannot read (not `service:Action`, or not a list), as `malformed: <it>`.
 */
export function unclassifiedVerbs(deleteActionsJson: string): string[] {
  const out = new Set<string>();
  for (const [type, actions] of Object.entries(deleteActionsOf(deleteActionsJson))) {
    if (!Array.isArray(actions)) {
      out.add(`malformed: ${type}`);
      continue;
    }
    for (const a of actions as unknown[]) {
      if (typeof a !== 'string' || !IAM_ACTION.test(a)) {
        out.add(`malformed: ${JSON.stringify(a)}`);
        continue;
      }
      const verb = actionVerb(a.slice(a.indexOf(':') + 1));
      if (!Object.hasOwn(VERB_ROLES, verb)) out.add(verb);
    }
  }
  return [...out].sort();
}

/** The baseline file's types: one per line, `#` comments and blank lines skipped. */
export function parseBaseline(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}
