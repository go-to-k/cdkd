import { isUsableAttemptedName } from '../../state/unsettled-properties.js';

export interface AssociatedRole {
  RoleArn: string;
  FeatureName?: string;
}

export interface LiveAssociatedRole {
  RoleArn?: string | undefined;
  FeatureName?: string | undefined;
}

export function associatedRoleKey(role: LiveAssociatedRole): string {
  return `${role.RoleArn ?? ''}\n${role.FeatureName ?? ''}`;
}

/** A malformed value must never read as empty: the gap between the two lists is what gets detached. */
export function associatedRoleList(
  value: unknown,
  options?: { featureNameRequired?: boolean }
): AssociatedRole[] | undefined {
  if (value == null) return [];
  if (!Array.isArray(value)) return undefined;
  const roles = new Map<string, AssociatedRole>();
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const { RoleArn: roleArn, FeatureName: featureName } = entry as Record<string, unknown>;
    if (typeof roleArn !== 'string' || roleArn === '') return undefined;
    if (featureName != null && typeof featureName !== 'string') return undefined;
    if (options?.featureNameRequired === true && !featureName) return undefined;
    const role = { RoleArn: roleArn, ...(featureName ? { FeatureName: featureName } : {}) };
    roles.set(associatedRoleKey(role), role);
  }
  return [...roles.values()];
}

/**
 * Neither Add* nor Remove* is idempotent. A role detached out of band is not re-attached while
 * previous still lists it.
 */
export function planAssociatedRoleChanges(
  desired: readonly AssociatedRole[],
  previous: readonly AssociatedRole[],
  live?: readonly LiveAssociatedRole[]
): { toAdd: AssociatedRole[]; toRemove: AssociatedRole[] } {
  const liveKeys = live === undefined ? undefined : new Set(live.map(associatedRoleKey));
  const desiredKeys = new Set(desired.map(associatedRoleKey));
  const previousKeys = new Set(previous.map(associatedRoleKey));
  return {
    toAdd: desired.filter((role) => {
      const key = associatedRoleKey(role);
      return !previousKeys.has(key) && !(liveKeys?.has(key) ?? false);
    }),
    toRemove: previous.filter((role) => {
      const key = associatedRoleKey(role);
      return !desiredKeys.has(key) && (liveKeys?.has(key) ?? true);
    }),
  };
}

/** Always a list: a role lost out of band must read as a change against the recorded list. */
export function associatedRolesReadback(
  live: readonly LiveAssociatedRole[] | undefined
): AssociatedRole[] {
  return (live ?? []).flatMap((role) =>
    role.RoleArn
      ? [{ RoleArn: role.RoleArn, ...(role.FeatureName ? { FeatureName: role.FeatureName } : {}) }]
      : []
  );
}

/**
 * Keep only live roles that cdkd names: the result is the previous side, so any other role would
 * be detached.
 */
export function associatedRolesNamed(
  live: unknown,
  recorded: unknown,
  desired: unknown,
  attempted: Iterable<string> | undefined
): AssociatedRole[] {
  const recordedRoles = associatedRoleList(recorded) ?? [];
  const desiredKeys = new Set((associatedRoleList(desired) ?? []).map(associatedRoleKey));
  const attemptedKeys = new Set([...(attempted ?? [])].filter(isUsableAttemptedName));
  const named = new Set([
    ...recordedRoles.map(associatedRoleKey),
    ...desiredKeys,
    ...attemptedKeys,
  ]);
  const held = (associatedRoleList(live) ?? []).filter((role) =>
    named.has(associatedRoleKey(role))
  );
  const heldKeys = new Set(held.map(associatedRoleKey));
  const detachedOutside = recordedRoles.filter((role) => {
    const key = associatedRoleKey(role);
    return desiredKeys.has(key) && !heldKeys.has(key) && !attemptedKeys.has(key);
  });
  return [...held, ...detachedOutside];
}

export function canonicalAssociatedRoles(value: unknown): unknown {
  return Array.isArray(value) ? (associatedRoleList(value) ?? value) : value;
}

export function associatedRoleArns(keys: Iterable<string>): string {
  return [...keys].map((key) => key.split('\n')[0] ?? '').join(', ');
}

/** Match the wording, not only the error class: the class also carries terminal errors. */
export function isRoleCallNotAvailableRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'InvalidDBClusterStateFault' || error.name === 'InvalidDBInstanceStateFault') &&
    (/is not available for IAM role association, disassociation, or updates/i.test(error.message) ||
      // `[\w-]`: feature names include `S3_INTEGRATION`.
      /is not available for [\w-]+ feature/i.test(error.message))
  );
}
