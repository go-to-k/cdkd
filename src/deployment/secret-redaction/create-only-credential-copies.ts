import {
  CREATE_ONLY_CREDENTIAL_ATTRIBUTES,
  createOnlyCredentialAttributesOf,
} from '../../provisioning/create-only-credential-attributes.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { holdsMaskLeaf } from './recorded-secrecy.js';
import { SECRET_MASK } from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';

/**
 * Process-wide needles of credentials seen in clear; state and exports write chokepoints mask
 * every copy.
 */
const needles = new Set<string>();
let spellingsCache: readonly string[] | undefined;

export function resetCreateOnlyCredentialNeedles(): void {
  needles.clear();
  spellingsCache = undefined;
}

/** Needle floor: any leaf containing a needle is masked, so short values would hit by chance. */
const CREDENTIAL_NEEDLE_FLOOR = Math.max(MIN_NEEDLE_LENGTH, 16);

const RECORD_PHYSICAL_ID = 'physicalId';

const CREDENTIAL_TYPES: readonly string[] = Object.keys(CREATE_ONLY_CREDENTIAL_ATTRIBUTES);

/**
 * Cheap gate: avoids a deep walk on every state/journal write; unrecognized state shapes are still
 * walked.
 */
export function mayCarryCreateOnlyCredentialText(text: string): boolean {
  return needles.size > 0 || CREDENTIAL_TYPES.some((type) => text.includes(type));
}

function isCredentialTyped(record: unknown): boolean {
  if (record === null || typeof record !== 'object') return false;
  const type = (record as { resourceType?: unknown }).resourceType;
  return typeof type === 'string' && createOnlyCredentialAttributesOf(type).length > 0;
}

const RECORD_MAP_KEY = 'resources';
const RECORD_LIST_KEYS = ['orphans', 'supersededResources'] as const;

function mayHoldCreateOnlyCredential(node: unknown): boolean {
  if (needles.size > 0) return true;
  if (node === null || typeof node !== 'object') return false;
  if (isCredentialTyped(node)) return true;
  const containers = node as Record<string, unknown>;
  const map = containers[RECORD_MAP_KEY];
  const lists = RECORD_LIST_KEYS.map((key) => containers[key]);
  if (map === undefined && lists.every((list) => list === undefined)) return true;
  if (map !== undefined && (map === null || typeof map !== 'object' || Array.isArray(map))) {
    return true;
  }
  if (lists.some((list) => list !== undefined && !Array.isArray(list))) return true;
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

const RECORD_CHILD_KEYS: ReadonlySet<string> = new Set(['previousState', 'state']);

const OUTPUT_BAG_KEYS: ReadonlySet<string> = new Set(['outputs', 'previousOutputs']);

function plaintextCredentialsIn(node: unknown): Set<string> {
  const found = new Set<string>();
  const seen = new Set<object>();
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
    // Records are judged by position: value bags must never register needles, whatever their key
    // or logical id names.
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

export function holdsPlaintextCreateOnlyCredential(node: unknown): boolean {
  if (!mayHoldCreateOnlyCredential(node)) return false;
  const found = plaintextCredentialsIn(node);
  noteCreateOnlyCredentials(node);
  return found.size > 0;
}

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

export function containsCreateOnlyCredential(text: string): boolean {
  if (needles.size === 0) return false;
  return spellings().some((needle) => text.includes(needle));
}

/**
 * Never mask a record's physicalId: a resource addressed by *** reads as deleted and is lost from
 * state.
 */
export function maskCreateOnlyCredentialCopiesCounted<T>(
  node: T,
  valueBag = false
): { value: T; masked: number } {
  if (needles.size === 0) return { value: node, masked: 0 };
  let masked = 0;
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

export function maskCreateOnlyCredentialValues<T>(node: T): T {
  return maskCreateOnlyCredentialCopiesCounted(node).value;
}

export function maskCreateOnlyCredentialOutputs<T>(outputs: T): T {
  return maskCreateOnlyCredentialCopiesCounted(outputs, true).value;
}

export function noteAndMaskCreateOnlyCredentials<T>(node: T): T {
  if (!mayHoldCreateOnlyCredential(node)) return node;
  noteCreateOnlyCredentials(node);
  return maskCreateOnlyCredentialValues(node);
}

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

export function maskCreateOnlyCredentialCopies<S extends Partial<StackState>>(
  sources: Readonly<Record<string, ResourceState>>,
  state: S
): S {
  if (Object.values(sources).some(isCredentialTyped))
    noteCreateOnlyCredentials({ resources: sources });
  return noteAndMaskCreateOnlyCredentials(state);
}
