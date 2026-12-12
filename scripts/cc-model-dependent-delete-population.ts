/**
 * go-to-k/cdkd#8172: the Cloud Control types whose DELETE handler may read
 * the previous resource model, which `DeleteResource` never sends, read off the delete handler's declared IAM actions
 * (`tests/fixtures/cfn-delete-handler-actions.json`, captured from AWS's
 * public schema bundle by `gen-ref-segment-coverage.ts --refresh-identifiers`):
 *
 * every delete that is not a pure removal: one removing nothing, or one that
 * detaches or writes beside its removal ({@link ModelDependentShape}).
 *
 * A type registered to an SDK provider is kept: a record of it is routed
 * through Cloud Control when its template sets an SDK-unwired property
 * (#614), and is then deleted through `DeleteResource` too. Every type of the population needs a verdict: a
 * `MODEL_DEPENDENT_DELETES` row (`src/provisioning/cloud-control/model-dependent-deletes.ts`)
 * or a line in `scripts/cc-model-dependent-delete-unreviewed-baseline.txt`,
 * which only shrinks (a measured type leaves it).
 */

/**
 * An action that removes the resource itself (case-insensitive, after an optional `Batch` /
 * `Admin`). `Reset` here is a service's reset-to-default delete (`ssm:ResetServiceSetting`),
 * which needs no model; it is not the `no-removal` shape below.
 */
const REMOVAL =
  /^(?:Batch|Admin)?(?:Delete|Remove|Drop|Terminate|Deregister|Unregister|Destroy|Purge|Release|Cancel|Close|Archive|Deprovision|Leave|Unsubscribe|Reset)|Deletion/i;

/** An action that detaches something (case-insensitive, after an optional `Batch` / `Admin` / `Start`). */
const DETACH =
  /^(?:Batch|Admin|Start)?(?:Deactivate|Disassociate|Detach|Disable|Unassign|Revoke|Stop|Reject|Withdraw)/i;

/**
 * An action that writes a value (`UpdateJobQueue` to disable it, `PutRolePolicy`,
 * `ChangeCidrCollection`, `UnauthorizeDataLake`), or a wildcard, which can do anything.
 * Grant and key side calls (`kms:CreateGrant`, `kms:RetireGrant`, `kms:Encrypt`) are not writes
 * of the resource.
 */
const WRITE = /^(?:Batch|Admin)?(?:Update|Modify|Put|Set|Patch|Associate|Replace|Change|Unauthorize)|\*/i;

/**
 * - `no-removal`: no action removes anything; the handler writes a value or detaches, and what
 *   it writes or detaches can come from the model (`AWS::CloudFormation::HookTypeConfig`,
 *   measured: NPE without it).
 * - `detach-first`: a removal beside a detach (`AWS::IAM::VirtualMFADevice`, measured: 409 in
 *   use without the model's `Users`).
 * - `write-first`: a removal beside a write (`batch:UpdateJobQueue` + `batch:DeleteJobQueue`).
 *
 * Only a delete whose actions are removals (plus reads and tagging) is outside: it acts on the
 * identifier.
 */
export type ModelDependentShape = 'no-removal' | 'detach-first' | 'write-first';

/** The shape of a delete handler's declared actions, or `undefined` when it is outside the population. */
export function deleteShape(actions: readonly string[]): ModelDependentShape | undefined {
  const names = actions
    .filter((a) => typeof a === 'string' && a.indexOf(':') > 0)
    .map((a) => a.slice(a.indexOf(':') + 1));
  if (!names.some((n) => REMOVAL.test(n))) return 'no-removal';
  if (names.some((n) => DETACH.test(n))) return 'detach-first';
  if (names.some((n) => WRITE.test(n))) return 'write-first';
  return undefined;
}

/**
 * Every type of the capture whose delete handler has a
 * {@link deleteShape}, sorted. Throws on an empty capture: a population read
 * from nothing would pass every check.
 */
export function modelDependentDeletePopulation(
  deleteActionsJson: string
): Map<string, ModelDependentShape> {
  const parsed = JSON.parse(deleteActionsJson) as { deleteActions?: Record<string, unknown> };
  const all = parsed.deleteActions;
  if (all === undefined || Object.keys(all).length === 0) {
    throw new Error('cfn-delete-handler-actions.json lists no deleteActions');
  }
  const out = new Map<string, ModelDependentShape>();
  for (const type of Object.keys(all).sort()) {
    const actions = all[type];
    const shape = deleteShape(Array.isArray(actions) ? (actions as string[]) : []);
    if (shape !== undefined) out.set(type, shape);
  }
  return out;
}

/** The baseline file's types: one per line, `#` comments and blank lines skipped. */
export function parseBaseline(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}
