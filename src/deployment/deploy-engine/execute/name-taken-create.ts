import type { FailedOperation } from '../../rollback-executor.js';
import type { ResourceState } from '../../../types/state.js';
import { isNameCollisionErrorFrom } from '../../retryable-errors.js';
import { nameKeyFor } from '../../replacement-name-holder/holder-probe.js';
import { usableRecordedName } from '../../secret-redaction/recorded-secrecy.js';
import { unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import {
  SENT_NAME_REWRITTEN,
  ownEntry,
  samePhysicalId,
} from '../../replacement-name-holder/name-keys.js';

const CREATE_NAME_TAKEN = Symbol.for('cdkd.createNameTaken');

/** Reads the verdict off the provider's error: the wrap's message does not relay the collision. */
export function markCreateNameTaken<E extends Error>(
  wrap: E,
  providerError: unknown,
  logicalId: string,
  changeType: string
): E {
  if (changeType !== 'CREATE' || !Object.isExtensible(wrap)) return wrap;
  // Never mark a nested-stack row as name-taken: its child may share the logical id, and the child
  // stack itself was created.
  if ((wrap as { resourceType?: unknown }).resourceType === 'AWS::CloudFormation::Stack') {
    return wrap;
  }
  if (!isNameCollisionErrorFrom(providerError, logicalId)) return wrap;
  Object.defineProperty(wrap, CREATE_NAME_TAKEN, {
    value: logicalId,
    enumerable: false,
    configurable: true,
  });
  return wrap;
}

function createNameTaken(error: unknown, logicalId: string): boolean {
  return (
    (typeof error === 'object' || typeof error === 'function') &&
    error !== null &&
    (error as Record<symbol, unknown>)[CREATE_NAME_TAKEN] === logicalId
  );
}

/** nameHeldBy only changes the advice; it never licenses a delete. */
export function nameTakenCreateFields(input: {
  error: unknown;
  logicalId: string;
  resourceType: string;
  recordsNoResource: boolean;
  attemptedProperties: Record<string, unknown> | undefined;
  resources: Record<string, ResourceState>;
  isUnsettled?: (logicalId: string) => boolean;
}): Pick<FailedOperation, 'nameTakenAtCreate' | 'nameHeldBy'> {
  if (!input.recordsNoResource || !createNameTaken(input.error, input.logicalId)) {
    return {};
  }
  const holder = stackRecordHoldingSentName(input);
  return holder === undefined
    ? { nameTakenAtCreate: true }
    : { nameTakenAtCreate: true, nameHeldBy: holder };
}

function rawAt(
  bag: Record<string, unknown> | undefined,
  path: readonly string[]
): { present: boolean; value: unknown } {
  let current: unknown = bag;
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      return { present: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { present: true, value: current };
}

/** A present but unreadable scope (masked, {{resolve:) must not read as the default. */
function scopeAt(
  bag: Record<string, unknown> | undefined,
  path: readonly string[],
  fallback: string | undefined
): string | undefined {
  const raw = rawAt(bag, path);
  return raw.present ? usableRecordedName(raw.value) : fallback;
}

function stackRecordHoldingSentName(input: {
  logicalId: string;
  resourceType: string;
  attemptedProperties: Record<string, unknown> | undefined;
  resources: Record<string, ResourceState>;
  isUnsettled?: (logicalId: string) => boolean;
}): string | undefined {
  if (ownEntry(SENT_NAME_REWRITTEN, input.resourceType) !== undefined) return undefined;
  const key = nameKeyFor(input.resourceType);
  if (key === undefined) return undefined;
  // The first name path present is the name; an unreadable one must not fall back to a later path.
  const firstName = (
    bag: Record<string, unknown> | undefined
  ): { present: boolean; value: string | undefined } => {
    for (const path of key.name) {
      const raw = rawAt(bag, path);
      if (raw.present) return { present: true, value: usableRecordedName(raw.value) };
    }
    return { present: false, value: undefined };
  };
  const sent = firstName(input.attemptedProperties).value;
  if (sent === undefined) return undefined;
  const scoped = (key.scope ?? []).length > 0;
  const keyProperties = [...key.name, ...(key.scope ?? [])].map((path) => path[0]!);
  const holder = Object.entries(input.resources).find(([otherId, record]) => {
    if (otherId === input.logicalId || record.resourceType !== input.resourceType) return false;
    if (input.isUnsettled?.(otherId) === true) return false;
    const unsettled = unsettledPropertiesOf(record);
    if (keyProperties.some((property) => unsettled.has(property))) return false;
    const recorded = firstName(record.properties);
    const held = recorded.present ? recorded.value : scoped ? undefined : record.physicalId;
    if (typeof held !== 'string' || !samePhysicalId(input.resourceType, held, sent)) return false;
    return (key.scope ?? []).every((path, i) => {
      const absent = (bag: Record<string, unknown> | undefined): boolean =>
        !rawAt(bag, path).present;
      // Only a catalog has one default for both; another scope may sit under a second property.
      if (path[0] === 'CatalogId' && absent(input.attemptedProperties) && absent(record.properties))
        return true;
      const fallback = key.scopeDefaults?.[i];
      const want = scopeAt(input.attemptedProperties, path, fallback);
      const got = scopeAt(record.properties, path, fallback);
      return want !== undefined && want === got;
    });
  });
  return holder?.[0];
}
