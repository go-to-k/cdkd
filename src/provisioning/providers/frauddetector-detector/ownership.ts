import type { Detector, EventType } from '@aws-sdk/client-frauddetector';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { usableText, type InlineKind } from '../../frauddetector-model.js';
import {
  deleteEntity,
  isInUse,
  isReadableName,
  readDetector,
  readEntity,
  readEventType,
  type FraudApi,
  type LiveEntity,
} from './api.js';
import { entityKey, eventTypeKey, inlineEntities, type DetectorModel } from './model.js';

/**
 * What cdkd created beside the detector. A template's `Inline: true` is no proof: a create takes an
 * event type or an outcome that exists, and an import takes everything.
 */
export const OWNED_KEY = 'cdkd:FraudDetectorOwned';
/** What an unfinished update made, until its successor records it under {@link OWNED_KEY}. */
export const CREATED_PATH = 'EventType.InlineCreated';

/** An ownership record is one text, where a secret name would stay readable. */
export const nameIsSecret = (key: string, mask: (text: string) => string): boolean =>
  mask(splitKey(key)[1]) !== splitKey(key)[1];

/** Every successful write replaces the whole record. */
export interface Owned {
  /** Counts those writes, so that a mark of an update before the last one is not read again. */
  generation: number;
  /** Entity key to the creation time AWS gave it: a name alone may hold another's entity. */
  entities: Map<string, string>;
  /**
   * Detector versions the record has pointed to and that may still exist. The one the last write
   * activated holds what served before it: a version id or {@link NONE_SERVED}.
   */
  versions: Map<string, string | null>;
  /** Rule versions cdkd made, as `id/version`: a version may also use one made by hand. */
  rules: Set<string>;
}

export const NONE_SERVED = 'none';

export const noneOwned = (): Owned => ({
  generation: 0,
  entities: new Map(),
  versions: new Map(),
  rules: new Set(),
});

const VERSION = 'version/';
export const versionKey = (id: string): string => `${VERSION}${id}`;

/** `value`: an entity's creation time, or for a version what it took over from. */
export const ownedItem = (generation: number, key: string, value: string | null): string =>
  `${generation}:${key}|${value ?? ''}`;

export function ownedText(owned: Owned): string {
  const sorted = <T>(map: ReadonlyMap<string, T>): Record<string, T> =>
    Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({
    generation: owned.generation,
    entities: sorted(owned.entities),
    versions: sorted(owned.versions),
    rules: [...owned.rules].sort(),
  });
}

/** `undefined`: the record predates this provider or came from CloudFormation. */
export function recordedOwned(
  attributes: Readonly<Record<string, unknown>> | undefined
): Owned | undefined {
  const text = usableText(attributes?.[OWNED_KEY]);
  if (text === undefined) return undefined;
  const owned = noneOwned();
  try {
    const parsed = JSON.parse(text) as Record<keyof Owned, unknown>;
    if (typeof parsed.generation === 'number') owned.generation = parsed.generation;
    for (const [key, time] of Object.entries((parsed.entities ?? {}) as object)) {
      if (typeof time === 'string' && time !== '') owned.entities.set(key, time);
    }
    for (const [id, served] of Object.entries((parsed.versions ?? {}) as object)) {
      owned.versions.set(id, typeof served === 'string' ? served : null);
    }
    for (const rule of Array.isArray(parsed.rules) ? parsed.rules : []) {
      if (typeof rule === 'string') owned.rules.add(rule);
    }
  } catch {
    // Unreadable: nothing is proven to be cdkd's.
  }
  return owned;
}

/** Adds what updates that failed since the record was written made. */
export function addUnfinished(
  owned: Owned,
  unfinished: ReadonlyMap<string, ReadonlySet<string>> | undefined
): void {
  for (const item of [...(unfinished?.get(CREATED_PATH) ?? [])].sort()) {
    const [, generation, key, value] = /^(\d+):([^|]+)\|(.*)$/.exec(item) ?? [];
    if (key === undefined || value === undefined || Number(generation) < owned.generation) continue;
    if (key.startsWith(VERSION)) owned.versions.set(key.slice(VERSION.length), value || null);
    else if (value !== '') owned.entities.set(key, value);
  }
}

const timeOf = (live: { createdTime?: string | undefined } | undefined): number =>
  Date.parse(live?.createdTime ?? '');

/**
 * What the creation times show about a detector that Cloud Control or CloudFormation created, whose
 * record names no owner. That create refuses an inline variable, label or entity type that exists,
 * so one no newer than the detector is taken as its own, also where a later CloudFormation update
 * took it over: a stack delete removes that one too. It takes an event type or an outcome that exists, so
 * one of those is its own only between the newest of its variables, labels and entity types, which it
 * creates first, and the detector. With none of them inline there is no lower bound and no proof.
 */
export async function ownedByCreationTimes(api: FraudApi, model: DetectorModel): Promise<Owned> {
  const owned = noneOwned();
  const detector = await readDetector(api, model.detectorId);
  const created = timeOf(detector);
  if (Number.isNaN(created)) return owned;
  let floor = Number.NaN;
  const claim = async (key: string, from: number): Promise<void> => {
    const live = await readByKey(api, key);
    const time = timeOf(live);
    if (!(time >= from && time <= created)) return;
    owned.entities.set(key, live!.createdTime!);
    if (from === 0 && !(time <= floor)) floor = time;
  };
  const entities = inlineEntities(model);
  for (const entity of entities.filter((e) => e.kind !== 'outcome')) {
    await claim(entityKey(entity), 0);
  }
  if (Number.isNaN(floor)) return owned;
  if (model.eventType.inline) await claim(eventTypeKey(model.eventType.name), floor);
  for (const entity of entities.filter((e) => e.kind === 'outcome')) {
    await claim(entityKey(entity), floor);
  }
  return owned;
}

/** Writes no read has confirmed yet: `made` once AWS has taken one. */
export type Attempts = Map<string, 'sent' | 'made'>;

/**
 * For a message. The name is masked on its own, as a short secret value is not recognised inside a
 * longer text. One that is a secret, now or in the record, is only counted.
 */
export function shownKeys(keys: Iterable<string>, mask: (text: string) => string): string {
  const all = [...keys];
  const shown = all.filter((key) => !nameIsSecret(key, mask) && isReadableName(splitKey(key)[1]));
  const hidden = all.length - shown.length;
  return [...shown, ...(hidden > 0 ? [`${hidden} entity(s) with a secret name`] : [])].join(', ');
}

export const readByKey = (
  api: FraudApi,
  key: string
): Promise<LiveEntity | EventType | Detector | undefined> => {
  const [kind, name] = splitKey(key);
  if (kind === 'detector') return readDetector(api, name);
  return kind === 'event-type' ? readEventType(api, name) : readEntity(api, kind, name);
};

/** Of `keys`, those AWS holds, or whose name is masked, and nothing shows to be cdkd's. */
export async function unprovenAmong(
  api: FraudApi,
  keys: readonly string[],
  owned: ReadonlyMap<string, string>
): Promise<string[]> {
  const left: string[] = [];
  for (const key of keys) {
    if (owned.has(key)) continue;
    if (!isReadableName(splitKey(key)[1]) || (await readByKey(api, key)) !== undefined) {
      left.push(key);
    }
  }
  return left;
}

export const detectorKey = (id: string): string => `detector/${id}`;

/**
 * A put of what exists moves only the update time. The two can differ by 1 ms on a new entity; a
 * wider allowance would take one another caller made within this call's own round trip.
 */
const isFresh = (
  live: { createdTime?: string | undefined; lastUpdatedTime?: string | undefined } | undefined
): boolean => Math.abs(timeOf(live) - Date.parse(live?.lastUpdatedTime ?? '')) < 10;

/**
 * Hands each entity shown to come from this call to `onCreated`. Returns the ones that exist and may
 * be another caller's: the write failed, or it updated one that existed. One AWS took and does not
 * show yet stays in `attempts`.
 */
export async function confirmAttempts(
  api: FraudApi,
  attempts: Attempts,
  onCreated: (key: string, createdTime: string, arn: string | undefined) => void
): Promise<string[]> {
  const unproven: string[] = [];
  for (const [key, state] of [...attempts]) {
    const live = await readByKey(api, key);
    if (live?.createdTime !== undefined) {
      const own = state === 'made' && (key.startsWith('variable/') || isFresh(live));
      if (own) onCreated(key, live.createdTime, live.arn);
      else unproven.push(key);
    } else if (state === 'made') continue;
    attempts.delete(key);
  }
  return unproven;
}

const splitKey = (key: string): [InlineKind | 'event-type' | 'detector', string] => {
  const cut = key.indexOf('/');
  return [key.slice(0, cut) as InlineKind | 'event-type' | 'detector', key.slice(cut + 1)];
};

/**
 * Deletes the listed entities cdkd created. One that another resource still uses, or that was made
 * again under the same name, stays: returned in `kept`.
 */
export async function deleteOwned(
  api: FraudApi,
  entities: ReadonlyMap<string, string>
): Promise<{ deleted: string[]; kept: string[] }> {
  const deleted: string[] = [];
  const kept: string[] = [];
  // An event type uses the rest, so it goes first.
  const first = ([key]: [string, string]): number => (key.startsWith('event-type/') ? 0 : 1);
  for (const [key, createdTime] of [...entities].sort((a, b) => first(a) - first(b))) {
    const [kind, name] = splitKey(key);
    const live = await readByKey(api, key);
    if (live === undefined) {
      deleted.push(key);
      continue;
    }
    if (live.createdTime !== createdTime) {
      kept.push(key);
      continue;
    }
    throwIfDeadlineExpired();
    try {
      await deleteEntity(api, kind as Exclude<typeof kind, 'detector'>, name);
      deleted.push(key);
    } catch (error) {
      if (!isInUse(error)) throw error;
      kept.push(key);
    }
  }
  return { deleted, kept };
}
