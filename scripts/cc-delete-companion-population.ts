/**
 * go-to-k/cdkd#8232: the types whose ordinary delete may leave a resource the
 * service created on the user's behalf, read off two captures of AWS's public
 * schema bundle (`gen-ref-segment-coverage.ts --refresh-identifiers`):
 * `tests/fixtures/cfn-create-handler-verbs.json` and
 * `tests/fixtures/cfn-delete-handler-actions.json`.
 *
 * A type is in the population when its CREATE handler may create something
 * in ANOTHER service (a `Create` or `Publish` verb, or a wildcard the capture
 * keeps as `service:*`, outside the type's own namespace; go-to-k/cdkd#8583)
 * and its DELETE handler holds no removal in that service: what the create
 * made there, the delete cannot remove. A delete's wildcard is not read as a
 * removal: whether it removes is unknown, and keeping the type a candidate
 * only asks for a verdict. Excluded namespaces:
 * `iam` (the account-wide service-linked role a create may make), `kms`
 * (`CreateGrant`), `sts` and `tag`.
 *
 * The permission lists are a candidate filter, not proof: a delete that holds
 * the removal can still keep what it made (`AWS::SageMaker::Domain` holds
 * `efs:DeleteFileSystem` and keeps the file system), so a MEASURED type joins
 * the check whatever this says. Every type of the population needs a verdict:
 * a `DELETE_COMPANION_ROWS` row or a `DELETE_LEAVES_NOTHING` entry
 * (`src/provisioning/cloud-control/delete-companions.ts`), or a line in
 * `scripts/cc-delete-companion-unreviewed-baseline.txt`, which only shrinks.
 */

const EXCLUDED_SERVICES = new Set(['iam', 'kms', 'sts', 'tag']);

const CREATING_VERB = /^(?:Create|Publish|\*)$/;

const REMOVAL = /^(?:Batch|Admin)?(?:Delete|Remove|Terminate|Deregister|Release|Purge|Destroy)/i;

/** The IAM namespace of a type's own service (`AWS::Logs::Integration` -> `logs`). */
function ownService(type: string): string {
  return (type.split('::')[1] ?? '').toLowerCase();
}

/**
 * Every type of the captures in the population, with the foreign services
 * its create may write to and its delete cannot remove from, sorted. Throws
 * on an empty capture: a population read from nothing would pass every check.
 */
export function deleteCompanionPopulation(
  createVerbsJson: string,
  deleteActionsJson: string
): Map<string, readonly string[]> {
  const creates = (JSON.parse(createVerbsJson) as { createVerbs?: Record<string, unknown> })
    .createVerbs;
  const deletes = (JSON.parse(deleteActionsJson) as { deleteActions?: Record<string, unknown> })
    .deleteActions;
  if (creates === undefined || Object.keys(creates).length === 0) {
    throw new Error('cfn-create-handler-verbs.json lists no createVerbs');
  }
  if (deletes === undefined || Object.keys(deletes).length === 0) {
    throw new Error('cfn-delete-handler-actions.json lists no deleteActions');
  }
  const out = new Map<string, readonly string[]>();
  for (const type of Object.keys(creates).sort()) {
    const verbs = creates[type];
    const created = new Set<string>();
    for (const entry of Array.isArray(verbs) ? (verbs as unknown[]) : []) {
      if (typeof entry !== 'string') continue;
      const [service = '', verb = ''] = entry.split(':');
      const ns = service.toLowerCase();
      if (CREATING_VERB.test(verb) && !EXCLUDED_SERVICES.has(ns)) created.add(ns);
    }
    const removable = new Set<string>();
    const actions = deletes[type];
    for (const action of Array.isArray(actions) ? (actions as unknown[]) : []) {
      if (typeof action !== 'string') continue;
      const [service = '', name = ''] = action.split(':');
      if (REMOVAL.test(name)) removable.add(service.toLowerCase());
    }
    const own = ownService(type);
    const left = [...created].filter((ns) => ns !== own && !removable.has(ns)).sort();
    if (left.length > 0) out.set(type, left);
  }
  return out;
}
