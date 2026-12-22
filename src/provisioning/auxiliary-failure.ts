/**
 * An auxiliary call's "already exists" must not read as a name collision (--replace deletes the
 * live resource): anchor it to a foreign logical id.
 */

const AUXILIARY_LOGICAL_ID_SUFFIX = '/auxiliary';

const MAX_DEPTH = 5;

export function auxiliaryLogicalId(ownerLogicalId: string): string {
  return `${ownerLogicalId}${AUXILIARY_LOGICAL_ID_SUFFIX}`;
}

/**
 * A fixed word, never the label: a label can carry a physical name, and `maskSecretsInError`
 * copies this `logicalId` verbatim.
 */
export const RETRY_AUXILIARY_OWNER = 'withRetry';

export function isAuxiliaryMarkOf(link: unknown, ownerLogicalId: string): boolean {
  try {
    if ((typeof link !== 'object' && typeof link !== 'function') || link === null) return false;
    const own = Object.getOwnPropertyDescriptor(link, 'logicalId');
    return isAuxiliaryMark(own) && own?.value === auxiliaryLogicalId(ownerLogicalId);
  } catch {
    return false;
  }
}

/**
 * The suffix alone is not enough (physical ids can end in `/auxiliary`); `maskSecretsInError` keys
 * on this same descriptor shape.
 */
function isAuxiliaryMark(descriptor: PropertyDescriptor | undefined): boolean {
  return (
    descriptor !== undefined &&
    descriptor.enumerable === false &&
    descriptor.writable === false &&
    typeof descriptor.value === 'string' &&
    descriptor.value.endsWith(AUXILIARY_LOGICAL_ID_SUFFIX)
  );
}

export function isAuxiliaryFailure(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      if (isAuxiliaryMark(Object.getOwnPropertyDescriptor(current, 'logicalId'))) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: unmarked, per the doc above.
  }
  return false;
}

const CREATED_BEFORE_FAILURE = Symbol.for('cdkd.createdBeforeFailure');

/**
 * Mark only where the create call is known to have returned: `rollback --revert-failed` deletes
 * this id.
 */
export function markCreatedBeforeFailure<E>(
  error: E,
  ownerLogicalId: string,
  resourceType: string,
  physicalId: string,
  createdResourceIdentity?: string
): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    if (physicalId === '') return error;
    Object.defineProperty(error, CREATED_BEFORE_FAILURE, {
      value: Object.freeze({
        logicalId: ownerLogicalId,
        resourceType,
        physicalId,
        ...(typeof createdResourceIdentity === 'string' &&
          createdResourceIdentity !== '' && { createdResourceIdentity }),
      }),
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Unmarkable: left as it is.
  }
  return error;
}

type CreatedMark = {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  createdResourceIdentity?: string;
};

function createdMarkOn(link: object): CreatedMark | undefined {
  const value = (link as Record<symbol, unknown>)[CREATED_BEFORE_FAILURE];
  if (typeof value !== 'object' || value === null) return undefined;
  const { logicalId, resourceType, physicalId, createdResourceIdentity } = value as Record<
    string,
    unknown
  >;
  if (
    typeof logicalId !== 'string' ||
    typeof resourceType !== 'string' ||
    typeof physicalId !== 'string' ||
    physicalId === ''
  ) {
    return undefined;
  }
  return typeof createdResourceIdentity === 'string' && createdResourceIdentity !== ''
    ? { logicalId, resourceType, physicalId, createdResourceIdentity }
    : { logicalId, resourceType, physicalId };
}

/** Match both logicalId and resourceType: a nested child may share its parent row's logical id. */
export function createdBeforeFailure(
  error: unknown,
  logicalId: string,
  resourceType: string
): string | undefined {
  return anchoredCreatedMark(error, logicalId, resourceType)?.physicalId;
}

export function createdResourceIdentityBeforeFailure(
  error: unknown,
  logicalId: string,
  resourceType: string
): string | undefined {
  return anchoredCreatedMark(error, logicalId, resourceType)?.createdResourceIdentity;
}

function anchoredCreatedMark(
  error: unknown,
  logicalId: string,
  resourceType: string
): CreatedMark | undefined {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null;
      depth++
    ) {
      const mark = createdMarkOn(current);
      if (mark) {
        return mark.logicalId === logicalId && mark.resourceType === resourceType
          ? mark
          : undefined;
      }
      const own = Object.getOwnPropertyDescriptor(current, 'logicalId');
      if (
        typeof own?.value === 'string' &&
        own.value !== logicalId &&
        !isAuxiliaryMarkOf(current, logicalId)
      ) {
        return undefined;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: no proof.
  }
  return undefined;
}

/**
 * Call at a nesting boundary: a child's marks read at the parent row would name a grandchild's
 * resource.
 */
export function clearCreatedBeforeFailure<E>(error: E): E {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null;
      depth++
    ) {
      if (Object.getOwnPropertyDescriptor(current, CREATED_BEFORE_FAILURE)?.configurable) {
        delete (current as Record<symbol, unknown>)[CREATED_BEFORE_FAILURE];
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: left as it is.
  }
  return error;
}

export function hasCreatedBeforeFailure(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null;
      depth++
    ) {
      if (createdMarkOn(current)) return true;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: no mark.
  }
  return false;
}

function firstCreatedMark(error: unknown): CreatedMark | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null;
    depth++
  ) {
    const mark = createdMarkOn(current);
    if (mark) return mark;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const SUPERSEDES_EARLIER_CREATE = Symbol.for('cdkd.supersedesEarlierCreate');

export function markSupersedesEarlierCreate<E>(error: E): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    Object.defineProperty(error, SUPERSEDES_EARLIER_CREATE, {
      value: true,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Unmarkable: left as it is.
  }
  return error;
}

function supersedesEarlierCreate(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null;
    depth++
  ) {
    if ((current as Record<symbol, unknown>)[SUPERSEDES_EARLIER_CREATE] === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Compare comma-separated members, not whole ids: SNS / SQS policy marks grow or shrink across
 * attempts of one create.
 */
export function replayMadeAnotherResource(earlier: unknown, later: unknown): boolean {
  try {
    const before = firstCreatedMark(earlier);
    const after = firstCreatedMark(later);
    if (
      before === undefined ||
      after === undefined ||
      before.logicalId !== after.logicalId ||
      before.resourceType !== after.resourceType ||
      supersedesEarlierCreate(later)
    ) {
      return false;
    }
    const members = (id: string): string[] => id.split(',').filter((member) => member !== '');
    const earlierMembers = new Set(members(before.physicalId));
    return !members(after.physicalId).some((member) => earlierMembers.has(member));
  } catch {
    return false;
  }
}

function unionOfSharedMembers(earlier: CreatedMark, later: CreatedMark): string | undefined {
  if (earlier.logicalId !== later.logicalId || earlier.resourceType !== later.resourceType) {
    return undefined;
  }
  const members = (id: string): string[] => id.split(',').filter((member) => member !== '');
  const laterMembers = members(later.physicalId);
  const earlierMembers = members(earlier.physicalId);
  if (!earlierMembers.some((member) => laterMembers.includes(member))) return undefined;
  const missing = earlierMembers.filter((member) => !laterMembers.includes(member));
  return missing.length === 0 ? undefined : [...laterMembers, ...missing].join(',');
}

/**
 * Carry the earlier mark: a replay's collision error proves nothing, and dropping it loses the
 * only record of the resource.
 */
export function carryCreatedBeforeFailure<E>(from: unknown, to: E): E {
  try {
    if (typeof to !== 'object' || to === null) return to;
    let current: unknown = from;
    let mark: CreatedMark | undefined;
    for (
      let depth = 0;
      depth < MAX_DEPTH * 2 && typeof current === 'object' && current !== null && !mark;
      depth++
    ) {
      mark = createdMarkOn(current);
      current = (current as { cause?: unknown }).cause;
    }
    if (!mark) return to;
    let probe: unknown = to;
    for (
      let depth = 0;
      depth < MAX_DEPTH * 2 && typeof probe === 'object' && probe !== null;
      depth++
    ) {
      const own = createdMarkOn(probe);
      if (own) {
        // Keep the earlier attempt's members only if the same create's marks share one, or
        // `--revert-failed` misses a target. Disjoint marks are another resource.
        const union = unionOfSharedMembers(mark, own);
        if (union !== undefined) {
          markCreatedBeforeFailure(
            probe,
            own.logicalId,
            own.resourceType,
            union,
            own.createdResourceIdentity
          );
        }
        return to;
      }
      probe = (probe as { cause?: unknown }).cause;
    }
    return markCreatedBeforeFailure(
      to,
      mark.logicalId,
      mark.resourceType,
      mark.physicalId,
      mark.createdResourceIdentity
    );
  } catch {
    return to;
  }
}

export function markAuxiliaryFailure<E>(error: E, ownerLogicalId: string): E {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const own = Object.getOwnPropertyDescriptor(current, 'logicalId');
      if (typeof own?.value === 'string') {
        if (isAuxiliaryMark(own)) return error;
      } else {
        if (Object.isExtensible(current) && own?.configurable !== false) {
          Object.defineProperty(current, 'logicalId', {
            value: auxiliaryLogicalId(ownerLogicalId),
            enumerable: false,
            writable: false,
            configurable: true,
          });
        }
        return error;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: left as it is, per the doc above.
  }
  return error;
}
