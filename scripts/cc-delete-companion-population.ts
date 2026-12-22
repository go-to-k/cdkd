/**
 * Permissions only filter candidates; each type needs a verdict row or a line in the shrink-only
 * unreviewed baseline.
 */

const EXCLUDED_SERVICES = new Set(['iam', 'kms', 'sts', 'tag']);

const CREATING_VERB = /^(?:Create|Publish|\*)$/;

const REMOVAL = /^(?:Batch|Admin)?(?:Delete|Remove|Terminate|Deregister|Release|Purge|Destroy)/i;

function ownService(type: string): string {
  return (type.split('::')[1] ?? '').toLowerCase();
}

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
