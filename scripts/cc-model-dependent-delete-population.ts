/**
 * SDK-provider types stay in: an SDK-unwired property routes them through Cloud Control. The
 * unreviewed baseline only shrinks.
 */

export type ActionRole = 'read' | 'side' | 'removal' | 'detach' | 'write';

export const VERB_ROLES: Readonly<Record<string, ActionRole>> = {
  get: 'read',
  describe: 'read',
  list: 'read',
  search: 'read',
  select: 'read',
  query: 'read',
  check: 'read',
  does: 'read',
  domain: 'read',
  decrypt: 'side',
  encrypt: 'side',
  generate: 'side',
  re: 'side',
  sign: 'side',
  retire: 'side',
  pass: 'side',
  assume: 'side',
  tag: 'side',
  untag: 'side',
  connect: 'side',
  api: 'side',
  allow: 'side',
  delete: 'removal',
  remove: 'removal',
  drop: 'removal',
  terminate: 'removal',
  deregister: 'removal',
  un: 'removal',
  release: 'removal',
  cancel: 'removal',
  close: 'removal',
  archive: 'removal',
  deprovision: 'removal',
  unsubscribe: 'removal',
  reset: 'removal',
  schedule: 'removal',
  end: 'removal',
  deactivate: 'detach',
  disassociate: 'detach',
  dissociate: 'detach',
  detach: 'detach',
  disable: 'detach',
  revoke: 'detach',
  reject: 'detach',
  stop: 'detach',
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
  gateway: 'write',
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
  start: 'write',
  subscribe: 'write',
  unauthorize: 'write',
  update: 'write',
  use: 'write',
};

/** `kms:RevokeGrant` stays a detach: which grant it revokes may come from the model. */
const SIDE_ACTION =
  /^(?:CreateGrant|CreateServiceLinkedRole|CreateTags|AddTags\w*|DeleteTags\w*|RemoveTags\w*|Delete\w*Tagging|TagGetWebIdentityToken)$/i;

/**
 * A removal, but beside another it does not make a `multi-removal`: the service-linked role is
 * never a model member.
 */
const SERVICE_LINKED_ROLE_DELETE = 'iam:deleteservicelinkedrole';

export const IAM_ACTION = /^[A-Za-z0-9-]+:(?:\*|[A-Za-z][A-Za-z0-9]*\*?)$/;

export function actionVerb(name: string): string {
  const rest = name.replace(/^(?:Batch|Admin)(?=[A-Z])/, '');
  const m = /^[A-Z]+(?![a-z])|^[A-Za-z][a-z]*|^\*/.exec(rest);
  return (m?.[0] ?? rest).toLowerCase();
}

export function actionRole(name: string): ActionRole {
  if (SIDE_ACTION.test(name)) return 'side';
  if (/^Start\w*Deletion$/i.test(name)) return 'removal';
  return VERB_ROLES[actionVerb(name)] ?? 'write';
}

export type ModelDependentShape = 'no-removal' | 'detach-first' | 'write-first' | 'multi-removal';

export function deleteShape(actions: readonly string[]): ModelDependentShape | undefined {
  // Keyed by `service:Action`: two services' `DeleteApplication` are two removals.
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

export function deleteActionsOf(deleteActionsJson: string): Record<string, unknown> {
  const parsed = JSON.parse(deleteActionsJson) as { deleteActions?: Record<string, unknown> };
  const all = parsed.deleteActions;
  if (all === undefined || Object.keys(all).length === 0) {
    throw new Error('cfn-delete-handler-actions.json lists no deleteActions');
  }
  return all;
}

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

export function parseBaseline(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}
