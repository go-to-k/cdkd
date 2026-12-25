type Model = Record<string, unknown>;

/**
 * Updatable top-level members a read returns as the first version holds them, mapped to the
 * read-only object holding the current version's.
 */
export const CURRENT_VERSION_MEMBERS: ReadonlyMap<
  string,
  { readonly current: string; readonly members: readonly string[] }
> = new Map([['AWS::MSK::Configuration', { current: 'LatestRevision', members: ['Description'] }]]);

/** `model` with those members as the current version holds them: absent where it holds none. */
export function withCurrentVersionMembers(resourceType: string, model: Model): Model {
  const row = CURRENT_VERSION_MEMBERS.get(resourceType);
  const current = row === undefined ? undefined : model[row.current];
  if (row === undefined || typeof current !== 'object' || current === null) return model;
  const out = { ...model };
  for (const member of row.members) {
    const value = (current as Model)[member];
    if (value === undefined || value === null) delete out[member];
    else out[member] = value;
  }
  return out;
}
