import type { InlinePolicyPrincipalKind, TemplateResource } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import {
  ANY,
  POLICY_LIST_FIELDS,
  PRINCIPAL_NAME_FIELDS,
  isInlinePolicyPrincipalType,
  isStandaloneInlinePolicyType,
  nameKey,
  ownPoliciesChange,
  policiesNames,
  principalKindOf,
  standaloneInlinePolicyOf,
} from './names.js';

function templatePrincipalKeys(
  entry: unknown,
  kind: InlinePolicyPrincipalKind,
  templateResources: Readonly<Record<string, TemplateResource>>,
  stateResources: Readonly<Record<string, ResourceState>>
): string[] {
  if (typeof entry === 'string') return [nameKey(entry)];
  const ref =
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)['Ref']
      : undefined;
  if (typeof ref !== 'string' || !Object.hasOwn(templateResources, ref)) return [ANY];
  const target = templateResources[ref]!;
  if (principalKindOf(target.Type) !== kind) return [ANY];
  return principalSelfKeys(ref, kind, target, stateResources);
}

function principalSelfKeys(
  logicalId: string,
  kind: InlinePolicyPrincipalKind,
  template: TemplateResource | undefined,
  stateResources: Readonly<Record<string, ResourceState>>
): string[] {
  const keys = [`ref:${logicalId}`];
  // An unreadable declared name must not key as ANY, or it collides with every principal; the
  // logical id covers it.
  const declared = template?.Properties?.[PRINCIPAL_NAME_FIELDS[kind]];
  const declaredKey = nameKey(declared);
  if (declaredKey !== ANY) keys.push(declaredKey);
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  if (record !== undefined && principalKindOf(record.resourceType) === kind) {
    const recordedKey = nameKey(record.physicalId);
    if (recordedKey !== ANY) keys.push(recordedKey);
  }
  return keys;
}

interface InlinePolicyClaim {
  kind: InlinePolicyPrincipalKind;
  principal: string;
  name: string;
}

function standaloneClaimSides(
  logicalId: string,
  change: ResourceChange,
  templateResources: Readonly<Record<string, TemplateResource>>,
  stateResources: Readonly<Record<string, ResourceState>>
): { desired: InlinePolicyClaim[]; old: InlinePolicyClaim[] } | undefined {
  const template = Object.hasOwn(templateResources, logicalId)
    ? templateResources[logicalId]
    : undefined;
  const desired = standaloneInlinePolicyOf(change.resourceType, template?.Properties ?? {});
  if (desired === undefined) return undefined;
  const { kind } = desired;
  const name = nameKey(desired.policyName);
  const sides = {
    desired: templatePrincipalKeys(desired.principal, kind, templateResources, stateResources).map(
      (principal) => ({ kind, principal, name })
    ),
    old: [] as InlinePolicyClaim[],
  };
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  if (record?.resourceType === change.resourceType) {
    const old = standaloneInlinePolicyOf(change.resourceType, record.properties)!;
    sides.old.push({ kind, principal: nameKey(old.principal), name: nameKey(old.policyName) });
  }
  return sides;
}

function inlinePolicyClaimsOf(
  logicalId: string,
  change: ResourceChange,
  templateResources: Readonly<Record<string, TemplateResource>>,
  stateResources: Readonly<Record<string, ResourceState>>
): InlinePolicyClaim[] {
  const template = Object.hasOwn(templateResources, logicalId)
    ? templateResources[logicalId]
    : undefined;
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  const recorded = record?.resourceType === change.resourceType ? record : undefined;
  const claims: InlinePolicyClaim[] = [];
  const cross = (kind: InlinePolicyPrincipalKind, principals: string[], names: string[]): void => {
    for (const principal of new Set(principals)) {
      for (const name of new Set(names)) claims.push({ kind, principal, name });
    }
  };
  const standalone = standaloneClaimSides(logicalId, change, templateResources, stateResources);
  if (standalone !== undefined) return [...standalone.desired, ...standalone.old];
  if (change.resourceType === 'AWS::IAM::Policy') {
    const desired = template?.Properties ?? {};
    const old = recorded?.properties ?? {};
    const names: string[] = [];
    if (desired['PolicyName'] !== undefined) names.push(nameKey(desired['PolicyName']));
    if (old['PolicyName'] !== undefined) names.push(nameKey(old['PolicyName']));
    // A physical id is the name, or `<name>:<role>` in the provider's old format.
    if (recorded !== undefined)
      names.push(
        nameKey(
          typeof recorded.physicalId === 'string'
            ? recorded.physicalId.split(':')[0]
            : recorded.physicalId
        )
      );
    if (names.length === 0) return claims;
    for (const kind of ['role', 'group', 'user'] as const) {
      const field = POLICY_LIST_FIELDS[kind];
      const principals: string[] = [];
      const listed = desired[field];
      if (Array.isArray(listed)) {
        for (const entry of listed) {
          principals.push(...templatePrincipalKeys(entry, kind, templateResources, stateResources));
        }
      } else if (listed !== undefined) {
        principals.push(ANY);
      }
      const held = old[field];
      if (Array.isArray(held)) principals.push(...held.map(nameKey));
      else if (held !== undefined && held !== null) principals.push(ANY);
      cross(kind, principals, names);
    }
    return claims;
  }
  const kind = principalKindOf(change.resourceType);
  if (kind === undefined) return claims;
  const writesPolicies =
    change.changeType === 'CREATE' ||
    (change.propertyChanges ?? []).some((c) => c.requiresReplacement) ||
    ownPoliciesChange(change);
  if (!writesPolicies) return claims;
  cross(kind, principalSelfKeys(logicalId, kind, template, stateResources), [
    ...policiesNames(template?.Properties?.['Policies']),
    ...policiesNames(recorded?.properties?.['Policies']),
  ]);
  return claims;
}

/** Only add an edge when neither row already depends on the other, so no cycle can form. */
export function orderInlinePolicyWriters(args: {
  writes: readonly string[];
  changes: ReadonlyMap<string, ResourceChange>;
  templateResources: Readonly<Record<string, TemplateResource>>;
  stateResources: Readonly<Record<string, ResourceState>>;
  dependencies: Map<string, Set<string>>;
  rank: (logicalId: string) => number;
}): Array<{ before: string; after: string }> {
  const { writes, changes, templateResources, stateResources, dependencies, rank } = args;
  const writers = writes.filter((id) => {
    const type = changes.get(id)?.resourceType;
    return (
      type === 'AWS::IAM::Policy' ||
      (type !== undefined &&
        (isInlinePolicyPrincipalType(type) || isStandaloneInlinePolicyType(type)))
    );
  });
  if (writers.length < 2) return [];

  const exact = new Map<string, Set<string>>();
  const loose: Array<{ id: string; claim: InlinePolicyClaim }> = [];
  const all: Array<{ id: string; claim: InlinePolicyClaim }> = [];
  for (const id of writers) {
    for (const claim of inlinePolicyClaimsOf(
      id,
      changes.get(id)!,
      templateResources,
      stateResources
    )) {
      all.push({ id, claim });
      if (claim.principal === ANY || claim.name === ANY) {
        loose.push({ id, claim });
        continue;
      }
      const key = JSON.stringify([claim.kind, claim.principal, claim.name]);
      const ids = exact.get(key) ?? new Set<string>();
      ids.add(id);
      exact.set(key, ids);
    }
  }

  const principalRows = new Set(
    writers.filter((id) => isInlinePolicyPrincipalType(changes.get(id)!.resourceType))
  );
  const standaloneRows = new Set(
    writers.filter((id) => isStandaloneInlinePolicyType(changes.get(id)!.resourceType))
  );
  const sides = new Map(
    [...standaloneRows].map((id) => [
      id,
      standaloneClaimSides(id, changes.get(id)!, templateResources, stateResources)!,
    ])
  );
  const sameClaim = (p: InlinePolicyClaim, q: InlinePolicyClaim): boolean =>
    p.kind === q.kind &&
    (p.principal === ANY || q.principal === ANY || p.principal === q.principal) &&
    (p.name === ANY || q.name === ANY || p.name === q.name);
  const releasesFor = (a: string, b: string): boolean =>
    sides.get(a)!.old.some((o) => sides.get(b)!.desired.some((d) => sameClaim(o, d)));
  const pairs = new Map<string, [string, string]>();
  const pair = (a: string, b: string): void => {
    if (a === b || (principalRows.has(a) && principalRows.has(b))) return;
    // A standalone policy's create is refused while its name is on the principal, so the releasing
    // writer goes first.
    const sa = standaloneRows.has(a);
    const sb = standaloneRows.has(b);
    let first: string | undefined;
    if (sa !== sb) first = sa ? b : a;
    else if (sa && sb) {
      const aReleases = releasesFor(a, b);
      const bReleases = releasesFor(b, a);
      if (aReleases !== bReleases) first = aReleases ? a : b;
    }
    first ??= rank(a) < rank(b) || (rank(a) === rank(b) && a < b) ? a : b;
    const [x, y] = first === a ? [a, b] : [b, a];
    pairs.set(JSON.stringify([x, y]), [x, y]);
  };
  for (const ids of exact.values()) {
    const list = [...ids];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) pair(list[i]!, list[j]!);
    }
  }
  const meets = (a: string, b: string): boolean => a === ANY || b === ANY || a === b;
  for (const { id, claim } of loose) {
    for (const other of all) {
      if (other.claim.kind !== claim.kind) continue;
      if (meets(claim.principal, other.claim.principal) && meets(claim.name, other.claim.name)) {
        pair(id, other.id);
      }
    }
  }
  if (pairs.size === 0) return [];

  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of dependencies.get(id) ?? []) stack.push(dep);
    }
    return false;
  };
  const added: Array<{ before: string; after: string }> = [];
  for (const [before, after] of pairs.values()) {
    if (reaches(after, before) || reaches(before, after)) continue;
    const deps = dependencies.get(after) ?? new Set<string>();
    deps.add(before);
    dependencies.set(after, deps);
    added.push({ before, after });
  }
  return added;
}
