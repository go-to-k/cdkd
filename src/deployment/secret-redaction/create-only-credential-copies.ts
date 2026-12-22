import {
  CREATE_ONLY_CREDENTIAL_ATTRIBUTES,
  createOnlyCredentialAttributesOf,
} from '../../provisioning/create-only-credential-attributes.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { holdsMaskLeaf } from './recorded-secrecy.js';
import { SECRET_MASK } from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';

/**
 * go-to-k/cdkd#8832: the create-only credentials
 * (`create-only-credential-attributes.ts`, an access key's `SecretAccessKey`)
 * this PROCESS has seen in the clear.
 *
 * The positional `NoEcho` arms mask what today's template reads. These needles
 * catch every copy they cannot position: a record an older cdkd wrote with the
 * value in the clear or embedded in a longer string, an old key's value after a
 * rotation moved its record out of `resources`, a journal segment, an exports
 * index entry. ONE set for the process, fed by every reader and writer of a
 * state-shaped object, so no writer depends on which records its own caller
 * held: a value seen once (a deploy-start load, a producer state read, a
 * create) is masked in everything written afterwards.
 *
 * The state backend applies it at its write chokepoints (`saveState`,
 * `putRawObject`) and the exports index at its put, so a writer added later is
 * covered without opting in. Process-global like `recordedSecretExpressions`:
 * a CLI process is one command.
 */
const needles = new Set<string>();
let spellingsCache: readonly string[] | undefined;

/** Test hook: forget every needle. */
export function resetCreateOnlyCredentialNeedles(): void {
  needles.clear();
  spellingsCache = undefined;
}

/**
 * A whole-state walk masks every leaf CONTAINING a needle (`resourceType`,
 * `stackName` included), so a needle must be long enough never to occur by
 * chance: a real `SecretAccessKey` is 40 characters; a short value (an
 * emulator's, a hand edit) is not treated as one.
 */
const CREDENTIAL_NEEDLE_FLOOR = Math.max(MIN_NEEDLE_LENGTH, 16);

const RECORD_PHYSICAL_ID = 'physicalId';

const CREDENTIAL_TYPES: readonly string[] = Object.keys(CREATE_ONLY_CREDENTIAL_ATTRIBUTES);

/**
 * The cheap gate every entry point takes first, so a process that never met a
 * create-only credential pays no walk on an ordinary deploy (performance: a
 * journal or state write must not grow a deep walk per write). Text: a needle
 * is known, or the body names a credential type. A state: a needle is known,
 * or a record of a container (`resources`, `orphans`, `supersededResources`)
 * or `node` itself is of a credential type; any other shape is walked.
 */
export function mayCarryCreateOnlyCredentialText(text: string): boolean {
  return needles.size > 0 || CREDENTIAL_TYPES.some((type) => text.includes(type));
}

function isCredentialTyped(record: unknown): boolean {
  if (record === null || typeof record !== 'object') return false;
  const type = (record as { resourceType?: unknown }).resourceType;
  return typeof type === 'string' && createOnlyCredentialAttributesOf(type).length > 0;
}

/** The record containers of a state body: a map of records, then lists of `{ state }` entries. */
const RECORD_MAP_KEY = 'resources';
const RECORD_LIST_KEYS = ['orphans', 'supersededResources'] as const;

function mayHoldCreateOnlyCredential(node: unknown): boolean {
  if (needles.size > 0) return true;
  if (node === null || typeof node !== 'object') return false;
  if (isCredentialTyped(node)) return true;
  const containers = node as Record<string, unknown>;
  const map = containers[RECORD_MAP_KEY];
  const lists = RECORD_LIST_KEYS.map((key) => containers[key]);
  // Not a state body (a journal, a record list): walk it.
  if (map === undefined && lists.every((list) => list === undefined)) return true;
  // Fail closed: a container of a shape this gate cannot read is walked.
  if (map !== undefined && (map === null || typeof map !== 'object' || Array.isArray(map))) {
    return true;
  }
  if (lists.some((list) => list !== undefined && !Array.isArray(list))) return true;
  // A record answers by its type; anything not shaped as one is walked.
  const mayHold = (record: unknown): boolean =>
    !isRecordShaped(record) || isCredentialTyped(record);
  if (map !== undefined && Object.values(map as Record<string, unknown>).some(mayHold)) {
    return true;
  }
  return lists.some(
    (list) =>
      Array.isArray(list) &&
      list.some(
        (entry) =>
          entry === null ||
          typeof entry !== 'object' ||
          mayHold((entry as { state?: unknown }).state)
      )
  );
}

function isRecordShaped(record: unknown): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    !Array.isArray(record) &&
    typeof (record as { resourceType?: unknown }).resourceType === 'string'
  );
}

/**
 * The children of a record that hold records (a journal op's, an orphan
 * entry's): every other child of a record is a value bag.
 */
const RECORD_CHILD_KEYS: ReadonlySet<string> = new Set(['previousState', 'state']);

/** A state body's or journal segment's output bags: values, never records. */
const OUTPUT_BAG_KEYS: ReadonlySet<string> = new Set(['outputs', 'previousOutputs']);

/** The plaintext create-only credentials held in records under `node`. */
function plaintextCredentialsIn(node: unknown): Set<string> {
  const found = new Set<string>();
  const seen = new Set<object>();
  // `isMap`: `value` is a state body's `resources` map (by POSITION), whose
  // entries are records whatever their logical ids.
  const walk = (value: unknown, isMap = false): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const record = value as Partial<ResourceState>;
    if (
      typeof record.resourceType === 'string' &&
      record.attributes !== null &&
      typeof record.attributes === 'object'
    ) {
      for (const name of createOnlyCredentialAttributesOf(record.resourceType)) {
        const attr = Object.hasOwn(record.attributes, name) ? record.attributes[name] : undefined;
        if (
          typeof attr === 'string' &&
          attr.length >= CREDENTIAL_NEEDLE_FLOOR &&
          !holdsMaskLeaf(attr)
        ) {
          found.add(attr);
        }
      }
    }
    // A VALUE bag is never a record: an object shaped like a key record
    // inside a property, an attribute or an output (a custom resource's
    // `Data`) must not register its strings as process-wide needles. Judged
    // by POSITION: a state body's `resources` map holds records whatever
    // their logical ids (`outputs`, `resources`), and a body's output bags
    // are values whatever their output names (`resourceType`, `physicalId`).
    const isRecord = !isMap && typeof record.resourceType === 'string';
    const holdsRecords = !isMap && ('resources' in record || 'operations' in record);
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isRecord && !RECORD_CHILD_KEYS.has(key)) continue;
      if (holdsRecords && OUTPUT_BAG_KEYS.has(key)) continue;
      walk(child, holdsRecords && key === RECORD_MAP_KEY);
    }
  };
  walk(node);
  return found;
}

/**
 * Record every create-only credential held in the clear anywhere under `node`.
 * Shape-based: any object with a string `resourceType` and an `attributes`
 * map is a record, so a state, an orphan entry, a superseded copy, a journal
 * segment's `previousState` and a bare record all feed it alike.
 */
export function noteCreateOnlyCredentials(node: unknown): void {
  if (!mayHoldCreateOnlyCredential(node)) return;
  for (const value of plaintextCredentialsIn(node)) {
    if (!needles.has(value)) {
      needles.add(value);
      spellingsCache = undefined;
    }
  }
}

/** The create-only credentials `node`'s records hold in the clear. */
export function plaintextCreateOnlyCredentialsIn(node: unknown): ReadonlySet<string> {
  return mayHoldCreateOnlyCredential(node) ? plaintextCredentialsIn(node) : new Set();
}

/**
 * Whether `node` holds a create-only credential in the clear in a record's
 * attribute: a state an older cdkd wrote, which a deploy saves once even with
 * nothing else to write (the migration). Notes what it finds.
 */
export function holdsPlaintextCreateOnlyCredential(node: unknown): boolean {
  if (!mayHoldCreateOnlyCredential(node)) return false;
  const found = plaintextCredentialsIn(node);
  noteCreateOnlyCredentials(node);
  return found.size > 0;
}

/**
 * The text forms a needle takes in a persisted string: the value itself, and
 * its base64 core at each of the three byte alignments (a legacy
 * `Fn::Base64` copy such as EC2 `UserData`).
 */
function spellings(): readonly string[] {
  if (spellingsCache !== undefined) return spellingsCache;
  const out: string[] = [];
  for (const value of needles) out.push(value, ...base64Cores(value));
  spellingsCache = out;
  return out;
}

function base64Cores(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const out: string[] = [];
  for (let pad = 0; pad < 3; pad++) {
    const encoded = Buffer.concat([Buffer.alloc(pad), bytes]).toString('base64');
    const core = encoded.slice(
      Math.ceil((8 * pad) / 6),
      Math.floor((8 * (pad + bytes.length)) / 6)
    );
    if (core.length >= CREDENTIAL_NEEDLE_FLOOR) out.push(core);
  }
  return out;
}

/** Whether `text` contains a needle in any spelling. */
export function containsCreateOnlyCredential(text: string): boolean {
  if (needles.size === 0) return false;
  return spellings().some((needle) => text.includes(needle));
}

/**
 * Mask every string leaf of `node` containing a needle as `***` WHOLE (an
 * inline `***` is indistinguishable from a user's literal). A `physicalId` is
 * never masked: a resource addressed by `***` reads as already deleted and is
 * lost from state while it lives on; plan time refuses a credential feeding a
 * create-only property (`create-only-credential-reads.ts`), so only a legacy
 * record can hold one. Returns the same object when nothing matched, and the
 * number of leaves masked.
 */
export function maskCreateOnlyCredentialCopiesCounted<T>(
  node: T,
  /** `node` is itself a value bag (an outputs bag): nothing in it is a record. */
  valueBag = false
): { value: T; masked: number } {
  if (needles.size === 0) return { value: node, masked: 0 };
  let masked = 0;
  // `spared`: this leaf is a RECORD's own `physicalId`. A record inside a
  // value bag (an output, a property) is no record: `inBag` follows the
  // parent's shape, as the needle walk does.
  // `isMap`: a state body's `resources` map, by position (see the needle walk).
  const walk = (value: unknown, spared: boolean, inBag: boolean, isMap = false): unknown => {
    if (typeof value === 'string') {
      if (spared || !containsCreateOnlyCredential(value)) return value;
      masked += 1;
      return SECRET_MASK;
    }
    if (Array.isArray(value)) {
      const out = value.map((item) => walk(item, false, inBag));
      return out.some((item, i) => item !== value[i]) ? out : value;
    }
    if (value !== null && typeof value === 'object') {
      let out: Record<string, unknown> | undefined;
      const isRecord =
        !inBag && !isMap && typeof (value as { resourceType?: unknown }).resourceType === 'string';
      const holdsRecords = !inBag && !isMap && ('resources' in value || 'operations' in value);
      for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
        const childInBag =
          inBag ||
          (isRecord && !RECORD_CHILD_KEYS.has(childKey)) ||
          (holdsRecords && OUTPUT_BAG_KEYS.has(childKey));
        const next = walk(
          child,
          isRecord && childKey === RECORD_PHYSICAL_ID,
          childInBag,
          holdsRecords && childKey === RECORD_MAP_KEY
        );
        if (next !== child) {
          out ??= { ...(value as Record<string, unknown>) };
          out[childKey] = next;
        }
      }
      return out ?? value;
    }
    return value;
  };
  return { value: walk(node, false, valueBag) as T, masked };
}

/** {@link maskCreateOnlyCredentialCopiesCounted} without the count. */
export function maskCreateOnlyCredentialValues<T>(node: T): T {
  return maskCreateOnlyCredentialCopiesCounted(node).value;
}

/**
 * Mask an OUTPUTS bag (the deploy's printed outputs, a scrubbed index): a
 * value shaped like a record keeps no `physicalId` exemption there.
 */
export function maskCreateOnlyCredentialOutputs<T>(outputs: T): T {
  return maskCreateOnlyCredentialCopiesCounted(outputs, true).value;
}

/**
 * Note then mask a state-shaped object about to be written: the backend's
 * `saveState`, and any writer holding an object rather than text.
 */
export function noteAndMaskCreateOnlyCredentials<T>(node: T): T {
  if (!mayHoldCreateOnlyCredential(node)) return node;
  noteCreateOnlyCredentials(node);
  return maskCreateOnlyCredentialValues(node);
}

/**
 * The write-chokepoint form for a serialized body: a JSON body is noted,
 * masked leaf-wise and re-serialized (2-space, as every raw writer does);
 * text that is not JSON has each needle spelling replaced inline. Returns
 * `body` itself when nothing matched.
 */
export function maskCreateOnlyCredentialText(body: string): string {
  if (!mayCarryCreateOnlyCredentialText(body)) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    if (!containsCreateOnlyCredential(body)) return body;
    let out = body;
    for (const needle of spellings()) out = out.split(needle).join(SECRET_MASK);
    return out;
  }
  noteCreateOnlyCredentials(parsed);
  if (!containsCreateOnlyCredential(body)) return body;
  const { value, masked } = maskCreateOnlyCredentialCopiesCounted(parsed);
  return masked === 0 ? body : JSON.stringify(value, null, 2);
}

/**
 * The last pass of the engine's state save: note the in-memory records'
 * credentials (a key created this deploy), then mask `state`.
 */
export function maskCreateOnlyCredentialCopies<S extends Partial<StackState>>(
  sources: Readonly<Record<string, ResourceState>>,
  state: S
): S {
  if (Object.values(sources).some(isCredentialTyped))
    noteCreateOnlyCredentials({ resources: sources });
  return noteAndMaskCreateOnlyCredentials(state);
}
