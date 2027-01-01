/**
 * Updating a non-create-only primaryIdentifier field moves the Cloud Control id, but the progress
 * event still reports the old one.
 */
import { getPrimaryIdentifierFields, primaryIdentifierFields } from '../cc-import-identifier.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { COMPOSITE_ID_SEPARATOR } from '../composite-id.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../create-only-snapshot.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../primary-identifier-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../read-only-snapshot.generated.js';
import { sdkIdAtMovedIdentifier } from '../sdk-id-at-moved-identifier.js';
import { isReadableBag, type ResourceState } from '../../types/state.js';

const PROPERTIES_PREFIX = '/properties/';

function updatableFieldsOf(type: string, pointers: readonly string[]): string[] {
  const fixed = [
    ...(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
    ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  ];
  return pointers.flatMap((pointer) => {
    if (!pointer.startsWith(PROPERTIES_PREFIX)) return [];
    const path = pointer.slice(PROPERTIES_PREFIX.length).split('/');
    const isFixed = fixed.some(
      (held) => held.length <= path.length && held.every((segment, i) => segment === path[i])
    );
    return isFixed || path.length !== 1 ? [] : [path[0]!];
  });
}

/** A type missing from either snapshot is never guessed movable. */
export const UPDATABLE_IDENTIFIER_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...PRIMARY_IDENTIFIER_SNAPSHOT].flatMap(([type, pointers]) => {
    if (!CREATE_ONLY_PATHS_SNAPSHOT.has(type) || !READ_ONLY_PATHS_SNAPSHOT.has(type)) return [];
    const fields = updatableFieldsOf(type, pointers);
    return fields.length === 0 ? [] : [[type, new Set(fields)] as const];
  })
);

function segmentOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.includes('{{resolve:') ? undefined : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

export type IdentifierAfterUpdate =
  | { readonly kind: 'moved'; readonly id: string }
  | { readonly kind: 'unplaced'; readonly fields: readonly string[] };

interface IdentifierUpdate {
  resourceType: string;
  physicalId: string;
  previous: Readonly<Record<string, unknown>>;
  desired: Readonly<Record<string, unknown>>;
}

function changedIdentifierFields(input: IdentifierUpdate): string[] {
  const updatable = UPDATABLE_IDENTIFIER_FIELDS.get(input.resourceType) ?? [];
  return [...updatable].filter(
    (field) => segmentOf(input.previous[field]) !== segmentOf(input.desired[field])
  );
}

export async function identifierAfterUpdate(
  input: IdentifierUpdate
): Promise<IdentifierAfterUpdate | undefined> {
  const changed = changedIdentifierFields(input);
  if (changed.length === 0) return undefined;
  if (changed.some((field) => segmentOf(input.desired[field]) === undefined)) {
    return identifierAfterUpdateWith(input, undefined);
  }
  return identifierAfterUpdateWith(input, await getPrimaryIdentifierFields(input.resourceType));
}

/** The committed snapshot's primaryIdentifier fields, for a caller that may make no AWS call. */
export function snapshotIdentifierFields(resourceType: string): readonly string[] | undefined {
  return primaryIdentifierFields(PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType));
}

export function identifierAfterUpdateWith(
  input: IdentifierUpdate,
  fields: readonly string[] | undefined
): IdentifierAfterUpdate | undefined {
  const updatable = UPDATABLE_IDENTIFIER_FIELDS.get(input.resourceType);
  const changed = changedIdentifierFields(input);
  if (updatable === undefined || changed.length === 0) return undefined;
  const unplaced = { kind: 'unplaced', fields: changed } as const;
  if (changed.some((field) => segmentOf(input.desired[field]) === undefined)) return unplaced;
  if (fields === undefined || changed.some((field) => !fields.includes(field))) return unplaced;

  const split = input.physicalId.split(COMPOSITE_ID_SEPARATOR);
  if (
    split.length === fields.length &&
    fields.every(
      (field, i) => !updatable.has(field) || split[i] === segmentOf(input.desired[field])
    )
  ) {
    return undefined;
  }
  const previous = fields.map((field) => segmentOf(input.previous[field]));
  let segments: string[] | undefined;
  if (
    previous.every((value) => value !== undefined) &&
    previous.join(COMPOSITE_ID_SEPARATOR) === input.physicalId
  ) {
    segments = previous as string[];
  } else {
    const placed =
      split.length === fields.length &&
      fields.every((field, i) => !updatable.has(field) || split[i] === previous[i]);
    if (placed) segments = split;
  }
  if (segments === undefined) return unplaced;

  const id = fields
    .map((field, i) => (changed.includes(field) ? segmentOf(input.desired[field])! : segments[i]!))
    .join(COMPOSITE_ID_SEPARATOR);
  return id === input.physicalId ? undefined : { kind: 'moved', id };
}

/** Compute from the id the call was handed, so a second send never re-derives from the moved one. */
export function identifierMover(
  target: { logicalId: string; resourceType: string; physicalId: string },
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>,
  log: { warn(message: string): void; addId(id: string): void }
): () => Promise<void> {
  const original = target.physicalId;
  let done: Promise<void> | undefined;
  return () =>
    (done ??= (async () => {
      const after = await identifierAfterUpdate({
        resourceType: target.resourceType,
        physicalId: original,
        previous,
        desired,
      });
      if (after === undefined) return;
      if (after.kind === 'moved') {
        log.addId(after.id);
        target.physicalId = after.id;
        return;
      }
      log.warn(
        `${target.logicalId} (${target.resourceType}): this update changed ${after.fields.join(', ')}, ` +
          `which Cloud Control's identifier for it carries, but cdkd could not place the recorded ` +
          `identifier's segments, so the record keeps the old one, which no longer addresses the ` +
          `resource (go-to-k/cdkd#8695). Re-adopt it under its new identifier with ` +
          `${cdkdRemedy('cdkd import')} (--resource ${target.logicalId}=<identifier>, --force).`
      );
    })());
}

/** Replace records, never edit them in place. */
export function healMovedCcIdentifiers(resources: Record<string, ResourceState>): string[] {
  const healed: string[] = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    if (record?.provisionedBy !== 'cc-api') continue;
    const updatable = UPDATABLE_IDENTIFIER_FIELDS.get(record.resourceType);
    const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(record.resourceType);
    if (updatable === undefined || pointers === undefined) continue;
    if (typeof record.physicalId !== 'string' || !isReadableBag(record.properties)) continue;
    const bag = record.properties as Record<string, unknown>;
    const fields = pointers.map((pointer) => pointer.slice(PROPERTIES_PREFIX.length));
    const split = record.physicalId.split(COMPOSITE_ID_SEPARATOR);
    if (split.length !== fields.length) continue;
    const formed = fields.map((field, i) =>
      updatable.has(field) ? segmentOf(bag[field]) : field in bag ? segmentOf(bag[field]) : split[i]
    );
    if (
      formed.some(
        (segment, i) =>
          segment === undefined || (!updatable.has(fields[i]!) && segment !== split[i])
      )
    )
      continue;
    const id = formed.join(COMPOSITE_ID_SEPARATOR);
    const spelling = (segment: string, field: string) =>
      field === 'Name' ? segment.replace(/\.$/, '').toLowerCase() : segment;
    if (formed.every((seg, i) => spelling(seg!, fields[i]!) === spelling(split[i]!, fields[i]!)))
      continue;
    resources[logicalId] = { ...record, physicalId: id };
    healed.push(logicalId);
  }
  return healed;
}

export function previousAtMovedIdentifier(
  resourceType: string,
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const rebased: Record<string, unknown> = { ...previous };
  for (const field of UPDATABLE_IDENTIFIER_FIELDS.get(resourceType) ?? []) {
    if (field in desired) rebased[field] = desired[field];
    else delete rebased[field];
  }
  return rebased;
}

const MOVED_IDENTIFIER = Symbol.for('cdkd.cc.movedIdentifier');

export function markMovedIdentifier<E>(
  error: E,
  logicalId: string,
  resourceType: string,
  physicalId: string
): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    if ((error as Record<symbol, unknown>)[MOVED_IDENTIFIER] !== undefined) return error;
    Object.defineProperty(error, MOVED_IDENTIFIER, {
      value: Object.freeze({ logicalId, resourceType, physicalId }),
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Unmarkable: left as it is.
  }
  return error;
}

export function movedIdentifierOf(
  error: unknown,
  logicalId: string,
  resourceType: string
): string | undefined {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < 10 && typeof current === 'object' && current !== null; depth++) {
      const mark = (current as Record<symbol, unknown>)[MOVED_IDENTIFIER] as
        | { logicalId?: unknown; resourceType?: unknown; physicalId?: unknown }
        | undefined;
      if (mark !== undefined) {
        return mark.logicalId === logicalId &&
          mark.resourceType === resourceType &&
          typeof mark.physicalId === 'string' &&
          mark.physicalId !== ''
          ? mark.physicalId
          : undefined;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: no mark.
  }
  return undefined;
}

/**
 * Keep the sent identifier fields, else healMovedCcIdentifiers reads it as moved back. SDK records
 * keep the SDK id form.
 */
export function recordAfterMovedFailure(
  record: ResourceState,
  error: unknown,
  logicalId: string,
  attempted: Readonly<Record<string, unknown>> | undefined
): ResourceState {
  const moved = movedIdentifierOf(error, logicalId, record.resourceType);
  if (moved === undefined) return record;
  const properties = isReadableBag(record.properties)
    ? (record.properties as Record<string, unknown>)
    : {};
  if (record.provisionedBy !== 'cc-api') {
    if (attempted === undefined) return record;
    const sdkId = sdkIdAtMovedIdentifier(
      record.resourceType,
      record.physicalId,
      properties,
      attempted
    );
    return {
      ...record,
      ...(sdkId !== undefined && { physicalId: sdkId }),
      properties: previousAtMovedIdentifier(record.resourceType, properties, attempted),
    };
  }
  if (moved === record.physicalId) return record;
  return {
    ...record,
    physicalId: moved,
    ...(attempted !== undefined && {
      properties: previousAtMovedIdentifier(record.resourceType, properties, attempted),
    }),
  };
}
