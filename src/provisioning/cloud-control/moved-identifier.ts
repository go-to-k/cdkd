/**
 * go-to-k/cdkd#8695: the Cloud Control identifier a resource holds after an
 * in-place update changed a field of it.
 *
 * Cloud Control addresses a resource by its schema `primaryIdentifier` values
 * joined with `|` in schema order. When a field of that identifier is neither
 * create-only nor read-only, an `UpdateResource` that changes it succeeds in
 * place and the resource is from then on addressed by the NEW values, while
 * the update's own progress event still reports the old identifier (measured,
 * `AWS::Route53::RecordSet`, us-east-1: removing `SetIdentifier`, renaming,
 * adding a set identifier and changing `Type` each moved the identifier; a
 * `GetResource` on the old one answered `NotFound`, and an absent
 * `SetIdentifier` is an empty last segment). Kept, the old identifier leaves
 * the record addressing nothing: the read-back fails, `drift` reports the
 * resource deleted and `destroy` leaves it in AWS.
 *
 * {@link UPDATABLE_IDENTIFIER_FIELDS} is the population, derived from cdkd's
 * committed registry snapshots so an ordinary update makes no extra call; the
 * field ORDER is the live schema's (`getPrimaryIdentifierFields`), read only
 * when one of those fields changed.
 */
import { getPrimaryIdentifierFields } from '../cc-import-identifier.js';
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
    // A field (or a parent of it) that cannot change never moves the identifier.
    const isFixed = fixed.some(
      (held) => held.length <= path.length && held.every((segment, i) => segment === path[i])
    );
    // A nested identifier member maps onto no top-level property, so an
    // updatable one cannot be placed; none exists in the snapshots.
    return isFixed || path.length !== 1 ? [] : [path[0]!];
  });
}

/** Per type, the top-level `primaryIdentifier` fields an in-place update may change. */
export const UPDATABLE_IDENTIFIER_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...PRIMARY_IDENTIFIER_SNAPSHOT].flatMap(([type, pointers]) => {
    // A type either snapshot lacks has unknown fixed fields: never guessed movable.
    if (!CREATE_ONLY_PATHS_SNAPSHOT.has(type) || !READ_ONLY_PATHS_SNAPSHOT.has(type)) return [];
    const fields = updatableFieldsOf(type, pointers);
    return fields.length === 0 ? [] : [[type, new Set(fields)] as const];
  })
);

/** The text a value takes in the identifier: an absent value is an empty segment. */
function segmentOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.includes('{{resolve:') ? undefined : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** What {@link identifierAfterUpdate} answers. */
export type IdentifierAfterUpdate =
  | { readonly kind: 'moved'; readonly id: string }
  /** A field moved, but the recorded id's segments could not be placed. */
  | { readonly kind: 'unplaced'; readonly fields: readonly string[] };

/**
 * The identifier `physicalId` moves to when an update takes `previous` to
 * `desired`, or `undefined` when no updatable identifier field changed (or
 * the new identifier equals the recorded one).
 *
 * The recorded id's segments are placed by the previous values: the whole
 * join must equal it, or, when a field the template leaves to AWS (a zone
 * chosen by `HostedZoneName`) is absent from the bag, a `|` split must give
 * one segment per field with every updatable one equal to its previous value.
 * Only the changed fields' segments are replaced; the rest keep the recorded
 * spelling.
 */
export async function identifierAfterUpdate(input: {
  resourceType: string;
  physicalId: string;
  previous: Readonly<Record<string, unknown>>;
  desired: Readonly<Record<string, unknown>>;
}): Promise<IdentifierAfterUpdate | undefined> {
  const updatable = UPDATABLE_IDENTIFIER_FIELDS.get(input.resourceType);
  if (updatable === undefined) return undefined;
  const changed = [...updatable].filter(
    (field) => segmentOf(input.previous[field]) !== segmentOf(input.desired[field])
  );
  if (changed.length === 0) return undefined;
  const unplaced = { kind: 'unplaced', fields: changed } as const;
  if (changed.some((field) => segmentOf(input.desired[field]) === undefined)) return unplaced;

  const fields = await getPrimaryIdentifierFields(input.resourceType);
  if (fields === undefined || changed.some((field) => !fields.includes(field))) return unplaced;

  // A send after the move (a #8098 re-send) is handed the moved id: it already
  // names the desired values, so there is nothing to move.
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

/**
 * Moves `target.physicalId` after an update's `UpdateResource` succeeded, once
 * per `update()` call: computed from the id the call was handed, so a second
 * send never re-derives from the moved one. An unplaced move is warned and
 * keeps the old id, as before.
 */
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

/**
 * Before the diff: a Cloud Control record an earlier cdkd updated in place
 * across an identifier field still holds the identifier it moved off (#8695).
 * Its properties name the live resource, so a record whose recorded id splits
 * into one segment per field, agrees with them on every fixed field the bag
 * holds and differs on an updatable one takes the identifier they form, in
 * memory; the deploy's save persists it. The field order is the committed
 * snapshot's (no call: an ordinary deploy pays nothing). Records are replaced,
 * never edited in place. Returns the healed logical ids.
 */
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
    // Only a real move: a Name Route 53 treats as the same (a trailing dot, case) is kept.
    const spelling = (segment: string, field: string) =>
      field === 'Name' ? segment.replace(/\.$/, '').toLowerCase() : segment;
    if (formed.every((seg, i) => spelling(seg!, fields[i]!) === spelling(split[i]!, fields[i]!)))
      continue;
    resources[logicalId] = { ...record, physicalId: id };
    healed.push(logicalId);
  }
  return healed;
}

/**
 * `previous` with `desired`'s updatable identifier fields, for a send after
 * the move: the moved resource already holds them, so a patch from the
 * original previous side would re-send their change (#8695).
 */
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

/**
 * go-to-k/cdkd#8701: stamps `error` with the identifier a successful send
 * moved the resource to, when `update()` then fails (a #7099 escalation, the
 * #8098 bound). The engine records it in place of the old one. Non-enumerable,
 * on `error` itself; a primitive or non-extensible throw is left unmarked.
 * Returns `error`.
 */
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

/** The identifier a {@link markMovedIdentifier} mark for `logicalId` carries on `error`'s cause chain. */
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
 * go-to-k/cdkd#8701: a failed UPDATE's record, at the identifier its send
 * moved the resource to (the error's mark), with the identifier fields the
 * attempted bag sent: the moved resource holds them, and a record keeping the
 * previous ones would read as moved back by {@link healMovedCcIdentifiers}.
 * Every other property keeps the previous value. Unmarked: `record` itself.
 *
 * go-to-k/cdkd#8704: an SDK record moved to (or reverted through) Cloud
 * Control (#6976) stays `provisionedBy: 'sdk'` and keeps the SDK id FORM, re-
 * formed from the sent identifier values ({@link sdkIdAtMovedIdentifier}), so
 * drift, destroy and `--revert-failed` address the live resource. An id the
 * type's former cannot place is kept, with the sent identifier fields.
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
    // An id the former cannot place (a CloudFormation-imported scalar, which
    // the SDK provider addresses by the record's Name / Type) keeps its id;
    // the properties still take the sent identifier fields.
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
