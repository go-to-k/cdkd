import { MIN_NEEDLE_LENGTH, isPlainObject } from './rules.js';
import { identityKeyFor } from './identity-keys.js';
import {
  canonicalCoordinates,
  isWhollyMask,
  maskAtCoordinates,
  noEchoLeavesOf,
  replaceAtCoordinates,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from './noecho-leaves.js';
import { mentionsMask, opensDynamicReferenceTo } from './recorded-secrecy.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import {
  isOffTemplateByProperties,
  maskedStringLeaves,
  removedKeyOf,
  type PriorSecretRecord,
} from './removed-secret-keys.js';
import { priorUnderKeysOf } from '../../provisioning/readback-key-aliases.js';

/**
 * A secret echoed by a READBACK under a key the template lacks
 * (go-to-k/cdkd#7158, go-to-k/cdkd#7152).
 *
 * `observedProperties` is masked by POSITION (`noEchoLeaves`, the record's own
 * references) and by the value scan's needles. An AWS readback can also echo a
 * `NoEcho` value, or a secret reference's plaintext, under a key the template
 * does not set at all (a derived field, a second spelling of the same input).
 * That copy is at no position, and when no needle covers it (a value shorter
 * than the needle floor, an unchanged resource whose
 * pass resolved nothing, a reference inside a list, two references with one
 * plaintext) it used to be persisted in plaintext.
 *
 * {@link withOffTemplateEchoesMasked} learns each such value from the readback
 * itself, AT the positions the record marks as secret, and masks every string
 * leaf under a template-absent key that contains it (or, for a value too short
 * to scan for, or one the physical id contains, that equals it). The masked coordinates
 * are recorded in `observedMaskedLeaves`, so `cdkd drift` reports them as not
 * compared (`maskedEcho`) instead of as drift, and `--accept` / `--revert`
 * re-mask them in the baselines they write.
 */

/** The record fields the pass reads and writes, structurally. */
export interface OffTemplateEchoRecord {
  resourceType?: unknown;
  properties?: Record<string, unknown>;
  observedProperties?: Record<string, unknown>;
  physicalId?: unknown;
  noEchoLeaves?: unknown;
  observedMaskedLeaves?: unknown;
}

/** Does a token the record's `properties` hold stand for a secret? */
export type SecretReferenceTest = (token: string) => boolean;

/**
 * The secret references of a record's persisted `properties`: every
 * `ssm-secure` / `secretsmanager` token, and every plain `ssm` token unless
 * `provenPublic` proves its parameter public (go-to-k/cdkd#7160).
 *
 * A plain `ssm` token is secret on the #1901 premise the value scan's
 * whole-token arm acts on: a deploy persists a `String` / `StringList`
 * parameter RESOLVED, so a token SURVIVING in a persisted bag names a
 * `SecureString` (`expressionMaySeedANeedle`). The premise is evidence the
 * record holds, not the token text: the same token in a template names a
 * public parameter as often as not. A record whose `properties` hold a
 * PUBLIC token breaks it: one `cdkd import` wrote before the #2944 refusal
 * marker, a hand edit, and the import warn path `refresh-observed-stack.ts`
 * names as an inherited residual. There the cost is an over-mask in the safe
 * direction: a template-absent key, which CloudFormation never compares,
 * reported as `maskedEcho`; the entry is kept until the template sets the
 * key (go-to-k/cdkd#7602: a recorded position never lapses on a changed
 * leaf). Only `cdkd state refresh-observed` holds a proof
 * (`PublicSsmProver`), which stops the token teaching a NEW position. Nothing
 * is sent from it (`--revert` sends AWS's own value at a masked position).
 * CloudFormation itself refuses the shape ("Non-secure ssm prefix was used
 * for secure parameter"); cdkd resolves it (#1901), so its plaintext reaches
 * the readback.
 */
export function secretReferenceTest(provenPublic?: ProvenPublicValue): SecretReferenceTest {
  return (token) =>
    opensDynamicReferenceTo(token, 'ssm-secure') ||
    opensDynamicReferenceTo(token, 'secretsmanager') ||
    (opensDynamicReferenceTo(token, 'ssm') && provenPublic?.(token) === undefined);
}

/** The value a plain `ssm` token was PROVEN public at, else `undefined`. */
export type ProvenPublicValue = (token: string) => string | undefined;

/**
 * Read a persisted `observedMaskedLeaves` field, tolerating a malformed one as
 * ABSENT, as {@link noEchoLeavesOf} reads its field.
 */
export function observedMaskedLeavesOf(record: {
  observedMaskedLeaves?: unknown;
}): NoEchoCoordinate[] | undefined {
  return noEchoLeavesOf({ noEchoLeaves: record.observedMaskedLeaves });
}

/**
 * `observed` with every coordinate the record names in `observedMaskedLeaves`
 * blanked to `null`, for a reader asking whether the bag holds a mask of
 * ANOTHER class (the #3595 re-capture selector).
 */
export function withoutObservedMaskedLeaves(
  observed: Record<string, unknown>,
  record: { observedMaskedLeaves?: unknown }
): Record<string, unknown> {
  const leaves = observedMaskedLeavesOf(record) ?? [];
  if (leaves.length === 0) return observed;
  return replaceAtCoordinates(
    observed,
    leaves.map((coordinate) => ({ coordinate, value: null }))
  );
}

/**
 * The plaintext a readback leaf holds for the secret reference(s) a recorded
 * leaf spells: the text between the literal prefix and suffix around ONE
 * token, else the whole readback leaf (it holds every plaintext the leaf
 * embeds). `undefined` when the readback does not line up with the template
 * text, or holds nothing but that text.
 */
export function plaintextFor(recorded: string, readback: unknown): string | undefined {
  if (typeof readback !== 'string' || readback === recorded || mentionsMask(readback)) {
    return undefined;
  }
  const tokens = dynamicReferenceTokens(recorded);
  if (tokens.length === 1) {
    const at = recorded.indexOf(tokens[0]!);
    const prefix = recorded.slice(0, at);
    const suffix = recorded.slice(at + tokens[0]!.length);
    if (
      readback.length >= prefix.length + suffix.length &&
      readback.startsWith(prefix) &&
      readback.endsWith(suffix)
    ) {
      return readback.slice(prefix.length, readback.length - suffix.length);
    }
    return undefined;
  }
  return tokens.length > 1 ? readback : undefined;
}

/** Each coordinate of a string leaf of `bag` that holds a SECRET reference, with the leaf. */
export function secretReferenceLeaves(
  bag: unknown,
  isSecretReference: SecretReferenceTest
): Array<{ coordinate: (string | number)[]; text: string }> {
  const out: Array<{ coordinate: (string | number)[]; text: string }> = [];
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (dynamicReferenceTokens(node).some((token) => isSecretReference(token))) {
        out.push({ coordinate: path, text: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
    }
  };
  walk(bag, []);
  return out;
}

/**
 * Does a readback element line up, BY POSITION, with the recorded one? Every
 * leaf must be equal, except a leaf the record holds as a secret (the mask, a
 * value carrying it, a secret reference): those are the positions being
 * learned. A key the readback lacks, or a shape that differs, refuses.
 */
export function corroborates(
  live: unknown,
  recorded: unknown,
  isSecretReference: SecretReferenceTest
): boolean {
  if (typeof recorded === 'string') {
    // The recorded side holding the mask is a position being learned.
    if (mentionsMask(recorded)) return true;
    if (dynamicReferenceTokens(recorded).some((token) => isSecretReference(token))) {
      return typeof live === 'string';
    }
    return live === recorded;
  }
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(live) &&
      live.length === recorded.length &&
      recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
    );
  }
  if (isPlainObject(recorded)) {
    return (
      isPlainObject(live) &&
      Object.entries(recorded).every(
        ([key, value]) =>
          Object.hasOwn(live, key) && corroborates(live[key], value, isSecretReference)
      )
    );
  }
  return live === recorded;
}

/**
 * How a readback list pairs with the recorded one: through the identity field
 * the two share, else by POSITION when every element corroborates
 * ({@link corroborates}: a reorder moves a public leaf onto a recorded one it
 * differs from, so it refuses). `undefined` when neither holds: a reordered
 * list would otherwise hand over another item's public value.
 */
export function listPairing(
  live: readonly unknown[],
  recorded: readonly unknown[],
  isSecretReference: SecretReferenceTest
): ((recordedIndex: number) => number | undefined) | undefined {
  const key = identityKeyFor(live, recorded);
  if (key !== undefined) {
    // The first live index per identity value, built once (go-to-k/cdkd#7188:
    // a scan per element made a wide keyed list quadratic). A value `===`
    // cannot match itself through a Map key (NaN) or by identity alone (an
    // object) keeps the scan.
    let firstIndex: Map<unknown, number> | undefined;
    return (index) => {
      const element = recorded[index];
      if (!isPlainObject(element)) return undefined;
      const wanted = element[key];
      if (typeof wanted === 'object' || Number.isNaN(wanted)) {
        const found = live.findIndex((item) => isPlainObject(item) && item[key] === wanted);
        return found < 0 ? undefined : found;
      }
      if (firstIndex === undefined) {
        firstIndex = new Map();
        live.forEach((item, i) => {
          if (isPlainObject(item) && !firstIndex!.has(item[key])) firstIndex!.set(item[key], i);
        });
      }
      return firstIndex.get(wanted);
    };
  }
  if (
    live.length === recorded.length &&
    recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
  ) {
    return (index) => index;
  }
  return undefined;
}

/**
 * The value a readback holds at `coordinate` of `properties`, each list
 * entered through {@link listPairing}, never a bare index. `undefined` where
 * nothing pairs.
 */
function readbackValueAt(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): unknown {
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return live;
}

/**
 * The READBACK coordinate of `coordinate` of `properties` whose LAST segment
 * is a key `properties` lacks (go-to-k/cdkd#7602): each list on the way is
 * entered through {@link listPairing}, as {@link isOffTemplate} re-enters it.
 * `undefined` where nothing pairs or the readback lacks the key.
 */
function readbackPathOf(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): (string | number)[] | undefined {
  const path: (string | number)[] = [];
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      path.push(index);
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    path.push(segment);
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return path;
}

/**
 * The coordinates of `observed`'s string leaves under a key `properties` lacks
 * that contain one of `needles` or equal one of `exact`. A list the template also holds is entered
 * only through {@link listPairing}; an unpaired element is a template
 * position, never an off-template one.
 */
function offTemplateEchoes(
  observed: Record<string, unknown>,
  properties: Record<string, unknown>,
  needles: readonly string[],
  exact: ReadonlySet<string>,
  isSecretReference: SecretReferenceTest
): (string | number)[][] {
  const hits: (string | number)[][] = [];
  const walk = (
    node: unknown,
    source: unknown,
    path: (string | number)[],
    offTemplate: boolean
  ): void => {
    if (typeof node === 'string') {
      if (offTemplate && (exact.has(node) || needles.some((needle) => node.includes(needle)))) {
        hits.push(path);
      }
      return;
    }
    if (Array.isArray(node)) {
      if (offTemplate) {
        node.forEach((item, i) => walk(item, undefined, [...path, i], true));
        return;
      }
      if (!Array.isArray(source)) return;
      const pairing = listPairing(node, source, isSecretReference);
      if (pairing === undefined) return;
      source.forEach((item, i) => {
        const index = pairing(i);
        if (index !== undefined) walk(node[index], item, [...path, index], false);
      });
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const absent = isPlainObject(source) && !Object.hasOwn(source, key);
      walk(
        value,
        isPlainObject(source) ? source[key] : undefined,
        [...path, key],
        offTemplate || absent
      );
    }
  };
  walk(observed, properties, [], false);
  return hits;
}

/**
 * Is `coordinate` of `observed` under a key `properties` does not set? The
 * coordinate's indices are READBACK indices (as {@link offTemplateEchoes}
 * records them), so a list the template also holds is entered through
 * {@link listPairing}, never by bare index: an identity-paired element can sit
 * at another index, or past the end of the template list. An element nothing
 * pairs is a template position.
 */
function isOffTemplate(
  observed: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): boolean {
  let live = observed;
  let source = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(source)) return false;
      const pairing = listPairing(live, source, isSecretReference);
      if (pairing === undefined) return false;
      const recordedIndex = source.findIndex((_, i) => pairing(i) === segment);
      if (recordedIndex < 0) return false;
      live = live[segment];
      source = source[recordedIndex];
      continue;
    }
    if (!isPlainObject(source)) return false;
    if (!Object.hasOwn(source, segment)) return true;
    live = isPlainObject(live) ? live[segment] : undefined;
    source = source[segment];
  }
  return false;
}

/** What {@link maskOffTemplateEchoes} reads. */
export interface OffTemplateEchoInput {
  /** The bag being written, the readback as this writer redacted it. */
  readonly bag: Record<string, unknown>;
  /** The same readback before any redaction; `bag` when the writer has no other. */
  readonly readback?: Record<string, unknown>;
  /** The record's `properties` as persisted (references, masks). */
  readonly properties: Record<string, unknown>;
  /** The resolved `properties` this deploy sent, when it wrote the record. */
  readonly resolvedProperties?: Record<string, unknown>;
  readonly noEchoLeaves?: unknown;
  readonly physicalId?: unknown;
  /** The record's `observedMaskedLeaves` before this write. */
  readonly previous?: unknown;
  /** Values that name nothing secret (the region, the stack name). */
  readonly publicTokens?: ReadonlySet<string> | undefined;
  /**
   * The value a plain `ssm` token was PROVED public at (`PublicSsmProver`,
   * go-to-k/cdkd#7160). A leaf whose readback holds that value teaches
   * nothing; one holding ANOTHER value (the parameter's value changed since
   * the deploy, or it was retyped) still does, as the value scan's mixed-leaf
   * proof admits only an equal one.
   */
  readonly provenPublic?: ProvenPublicValue | undefined;
  /**
   * go-to-k/cdkd#7602: the previous generation(s) of the record (the stored
   * record a deploy's in-place update replaced; a rollback's forward record).
   * A position one held as secret under a key `properties` now lacks is
   * masked whole and named, and its `observedMaskedLeaves` are carried.
   */
  readonly prior?: readonly PriorSecretRecord[] | undefined;
}

/**
 * Mask, in `bag`, every string leaf under a key the template lacks that
 * echoes a value the record marks as secret, and return where
 * (`observedMaskedLeaves`, empty for none).
 *
 * The values are read off the RAW `readback` and the `resolvedProperties`:
 * - at each `noEchoLeaves` coordinate: the readback's leaf (through
 *   {@link listPairing}) and the resolved leaf, each WHOLE, so a sub-floor
 *   value embedded in a longer leaf is covered by that leaf;
 * - at each leaf of `properties` holding a secret reference
 *   ({@link secretReferenceTest}: an `ssm-secure` / `secretsmanager` one, or a
 *   plain `ssm` one no proof calls public): the readback's plaintext for it
 *   (the text between the template's literal prefix and suffix).
 *
 * A value equal to one of `publicTokens` (the region, the stack name) is
 * never learned. A value shorter than the needle floor, or one the physical id
 * contains (AWS publishes the id and state keeps it in the clear), masks only
 * a leaf EQUAL to it: as a substring it would match incidental text, so a
 * public leaf that merely contains it stays in the clear. The cost is an
 * over-mask of a public leaf that happens to equal such a value (a short
 * secret like `1` beside a count of `1`): the position is named in
 * `observedMaskedLeaves`, so drift reports it as `maskedEcho` (not compared,
 * exit 0) and `--revert` sends nothing for it, rather than a plaintext copy
 * of the secret being persisted.
 *
 * The echoes are FOUND in the raw readback too, so one this write already
 * masked (a needle of the value scan) is named as well: a mask no field names
 * is phantom drift. A leaf the scan rewrote into its reference keeps it (drift
 * resolves it). A `previous` entry is kept, and masked again wherever the bag
 * shows it, while it stays under a key the template lacks — go-to-k/cdkd#7602.
 *
 * A `prior` generation's secret position (a reference, the mask, a
 * `noEchoLeaves` coordinate) under a key the template now lacks masks the
 * readback WHOLE at that key: a keep-on-removal update leaves the value in AWS.
 * Known bound: a removed key inside an element of a list nothing pairs (no
 * shared `Name` / `Key` identity field, `identity-keys.ts`, and a changed
 * length or a reorder) is not found; a named entry under such a list is
 * dropped by `isOffTemplate` the same way. No keep fix on main removes a key
 * there (CloudFront `Origins[]` keeps only the `OriginSslProtocols` enum).
 */
export function maskOffTemplateEchoes(input: OffTemplateEchoInput): {
  bag: Record<string, unknown>;
  leaves: (string | number)[][];
} {
  const { bag, properties, publicTokens } = input;
  const readback = input.readback ?? bag;
  const resolved = input.resolvedProperties ?? properties;
  const physicalId = typeof input.physicalId === 'string' ? input.physicalId : '';
  const isSecretReference = secretReferenceTest(input.provenPublic);
  const needles = new Set<string>();
  // Whole-leaf-only values (go-to-k/cdkd#7181; a Set: one lookup per leaf,
  // whatever their count).
  // A sub-floor value embedded in a longer leaf is covered by the
  // noEchoLeaves arm, which learns that leaf whole.
  const exact = new Set<string>();
  // `whole: false` for a readback value that differs from the plaintext this
  // write holds for the same position: a short one is then usually AWS's
  // placeholder (`0`, an empty-ish default), and as a whole-leaf value it
  // would over-mask an equal public leaf on a stack whose secrets are all
  // long. Known bound: if AWS instead returns a NORMALIZED spelling of a 1-3
  // character secret (case-folded, trimmed), an off-template leaf equal to
  // that spelling stays in the clear; the held plaintext is still learned.
  const learn = (value: unknown, whole = true): void => {
    if (typeof value !== 'string' || value === '') return;
    // A readback or resolved leaf, never a record bag: one carrying the mask
    // already teaches nothing.
    if (mentionsMask(value)) return;
    if (publicTokens?.has(value) === true) return;
    if (value.length < MIN_NEEDLE_LENGTH || physicalId.includes(value)) {
      if (whole) exact.add(value);
    } else needles.add(value);
  };
  const corroborated = (live: unknown, held: unknown): boolean =>
    typeof held !== 'string' || mentionsMask(held) || held === live;
  for (const coordinate of noEchoLeavesOf({ noEchoLeaves: input.noEchoLeaves }) ?? []) {
    const live = readbackValueAt(readback, resolved, coordinate, isSecretReference);
    const held = valueAtCoordinate(resolved, coordinate);
    learn(live, corroborated(live, held));
    learn(held);
  }
  for (const { coordinate, text } of secretReferenceLeaves(properties, isSecretReference)) {
    const live = plaintextFor(
      text,
      readbackValueAt(readback, properties, coordinate, isSecretReference)
    );
    const held = plaintextFor(text, valueAtCoordinate(resolved, coordinate));
    learn(live, held === undefined || held === live);
    learn(held);
  }
  // A leaf whose one token is proven public teaches only a value other than the proven one.
  // Known limits (no leak, the pre-#7160 behaviour): a leaf with two proven tokens, and one
  // inside an unkeyed list, which pairs only when the readback equals the recorded token.
  const provenPublic = input.provenPublic;
  if (provenPublic !== undefined) {
    const proven = (token: string): boolean =>
      opensDynamicReferenceTo(token, 'ssm') && provenPublic(token) !== undefined;
    for (const { coordinate, text } of secretReferenceLeaves(properties, proven)) {
      const tokens = dynamicReferenceTokens(text);
      if (tokens.length !== 1) continue;
      const live = plaintextFor(
        text,
        readbackValueAt(readback, properties, coordinate, isSecretReference)
      );
      if (live !== provenPublic(tokens[0]!)) learn(live);
    }
  }
  // go-to-k/cdkd#7602: a position a PRIOR generation held as secret, under a
  // key this template removed. AWS may keep the value (a keep-on-removal
  // update sends nothing), and nothing else names it: masked WHOLE at the
  // removed key, and its plaintext learned for an echo elsewhere.
  const removedHits: (string | number)[][] = [];
  const unread: NoEchoCoordinate[] = [];
  for (const prior of input.prior ?? []) {
    const priorProperties = prior.properties;
    if (!isPlainObject(priorProperties)) continue;
    const positions: Array<{ coordinate: NoEchoCoordinate; text?: string }> = [
      ...secretReferenceLeaves(priorProperties, isSecretReference),
      ...maskedStringLeaves(priorProperties, mentionsMask).map((coordinate) => ({ coordinate })),
      ...(noEchoLeavesOf(prior) ?? []).map((coordinate) => ({ coordinate })),
    ];
    for (const { coordinate, text } of positions) {
      const removal = removedKeyOf(coordinate, priorProperties, properties);
      if (removal === undefined) continue;
      const at = readbackPathOf(readback, properties, removal.removed, isSecretReference);
      if (at === undefined) {
        // The bag does not show the key (a baseline this write did not
        // re-read, a capture that failed): the position alone is kept, for
        // the next writer that reads the resource back.
        unread.push(removal.removed);
        continue;
      }
      removedHits.push(at);
      const leaf = readbackValueAt(
        valueAtCoordinate(readback, at),
        valueAtCoordinate(
          priorProperties,
          coordinate.slice(0, coordinate.length - removal.rest.length)
        ),
        removal.rest,
        isSecretReference
      );
      learn(text === undefined ? leaf : plaintextFor(text, leaf));
    }
    // A prior that holds RESOLVED values (the automatic rollback's in-memory
    // forward record) spells no reference: there, a removed key whose leaf
    // THIS write's value scan rewrote into a secret reference or the mask is
    // the evidence the key held a secret.
    for (const coordinate of maskedStringLeaves(priorProperties, () => true)) {
      // A top-level key the template still sets unchanged removed nothing:
      // skipped before the list pairing below walks it (a large keyed list).
      const top = coordinate[0];
      if (
        typeof top === 'string' &&
        Object.hasOwn(properties, top) &&
        JSON.stringify(properties[top]) === JSON.stringify(priorProperties[top])
      ) {
        continue;
      }
      const removal = removedKeyOf(coordinate, priorProperties, properties);
      if (removal === undefined) continue;
      const at = readbackPathOf(readback, properties, removal.removed, isSecretReference);
      if (at === undefined) continue;
      const written = valueAtCoordinate(bag, at);
      if (
        maskedStringLeaves(written, mentionsMask).length > 0 ||
        secretReferenceLeaves(written, isSecretReference).length > 0
      ) {
        removedHits.push(at);
      }
    }
  }
  const found =
    needles.size === 0 && exact.size === 0
      ? []
      : offTemplateEchoes(readback, properties, [...needles], exact, isSecretReference);
  const hits = [
    ...found.filter((coordinate) => {
      const leaf = valueAtCoordinate(bag, coordinate);
      if (leaf === undefined) return false;
      return !(
        typeof leaf === 'string' &&
        !mentionsMask(leaf) &&
        dynamicReferenceTokens(leaf).length > 0
      );
    }),
    // A removed key is named even where this write's value scan rewrote the
    // leaf into its reference (a pass that resolved it, as the automatic
    // rollback's does): the next pass resolves nothing, and only the name
    // keeps the position masked then. `maskWholeValue` keeps a whole token.
    ...removedHits.filter((coordinate) => valueAtCoordinate(bag, coordinate) !== undefined),
  ];
  const masked = hits.length === 0 ? bag : maskAtCoordinates(bag, hits);
  // go-to-k/cdkd#7602: a recorded entry is KEPT, and its leaf masked again,
  // for as long as it stays under a key the template lacks (a template that
  // sets the key again owns the position) and the readback still holds
  // something there, or a writer masked an ancestor whole. The record keeps no
  // value to show that a fresh readback there no longer holds the secret, and
  // the needle that found it may be gone (the reference removed from the
  // template), so the entry never lapses on a changed leaf: an over-mask of a
  // key CloudFormation never compares (drift reports it `maskedEcho`).
  const previous = [
    ...(observedMaskedLeavesOf({ observedMaskedLeaves: input.previous }) ?? []),
    ...(input.prior ?? []).flatMap((prior) => observedMaskedLeavesOf(prior) ?? []),
  ];
  const holdsMaskAbove = (coordinate: NoEchoCoordinate): boolean =>
    coordinate.some((_, i) => isWhollyMask(valueAtCoordinate(masked, coordinate.slice(0, i + 1))));
  // An entry the bag does not show is kept too, judged on `properties` alone:
  // a bag this write did not re-read (a skipped or failed capture, a stale
  // baseline) is no evidence AWS stopped holding the value.
  const shown = (coordinate: NoEchoCoordinate): boolean =>
    valueAtCoordinate(masked, coordinate) !== undefined || holdsMaskAbove(coordinate);
  const kept = [...previous, ...unread].filter((coordinate) =>
    shown(coordinate)
      ? isOffTemplate(masked, properties, coordinate, isSecretReference)
      : isOffTemplateByProperties(properties, coordinate)
  );
  const remasked = maskAtCoordinates(
    masked,
    kept.filter((coordinate) => shown(coordinate) && !holdsMaskAbove(coordinate))
  );
  return { bag: remasked, leaves: canonicalCoordinates([...kept, ...hits]) };
}

/**
 * go-to-k/cdkd#7602: the `observedMaskedLeaves` of a record saved WITHOUT a
 * readback. No leaf can be masked, but the positions a secret was recorded or
 * removed at are kept, so the next writer that reads the resource back masks
 * them: dropping them would leave that writer nothing to find a kept value by.
 */
function positionsWithoutReadback(
  properties: Record<string, unknown>,
  previous: unknown,
  prior: readonly PriorSecretRecord[]
): (string | number)[][] {
  const isSecretReference = secretReferenceTest();
  const out: NoEchoCoordinate[] = [
    ...(observedMaskedLeavesOf({ observedMaskedLeaves: previous }) ?? []),
    ...prior.flatMap((record) => observedMaskedLeavesOf(record) ?? []),
  ].filter((coordinate) => isOffTemplateByProperties(properties, coordinate));
  for (const record of prior) {
    if (!isPlainObject(record.properties)) continue;
    for (const coordinate of [
      ...secretReferenceLeaves(record.properties, isSecretReference).map((leaf) => leaf.coordinate),
      ...maskedStringLeaves(record.properties, mentionsMask),
      ...(noEchoLeavesOf(record) ?? []),
    ]) {
      const removal = removedKeyOf(coordinate, record.properties, properties);
      if (removal !== undefined) out.push(removal.removed);
    }
  }
  return canonicalCoordinates(out);
}

/**
 * {@link maskOffTemplateEchoes} over a whole record about to be persisted:
 * `record` is the redacted one, `raw` the same record before this save's
 * redaction (its fresh readback and, on a write, the resolved `properties`).
 * Sets `observedMaskedLeaves`, omitted when empty. Returns `record` by
 * identity when nothing changed.
 *
 * `prior` (go-to-k/cdkd#7602): the previous generation(s) of the record, for
 * a writer that replaced it (`OffTemplateEchoInput.prior`). A record with no
 * readback keeps its positions (`positionsWithoutReadback`).
 */
export function withOffTemplateEchoesMasked<R extends OffTemplateEchoRecord>(
  record: R,
  raw: {
    readonly properties?: Record<string, unknown>;
    readonly readback?: Record<string, unknown>;
  },
  publicTokens?: ReadonlySet<string>,
  earlier: readonly PriorSecretRecord[] = []
): R {
  const observed = record.observedProperties;
  // go-to-k/cdkd#8848: a template that switched a key's spelling removed no block.
  const prior = earlier.map((generation) =>
    priorUnderKeysOf(record.resourceType, record.properties, generation)
  );
  if (observed === undefined) {
    const positions = positionsWithoutReadback(
      record.properties ?? {},
      record.observedMaskedLeaves,
      prior
    );
    if (JSON.stringify(positions) === JSON.stringify(observedMaskedLeavesOf(record) ?? [])) {
      if (positions.length > 0 || record.observedMaskedLeaves === undefined) return record;
    }
    const next = { ...record };
    if (positions.length > 0) next.observedMaskedLeaves = positions;
    else delete next.observedMaskedLeaves;
    return next;
  }
  const { bag, leaves } = maskOffTemplateEchoes({
    bag: observed,
    ...(raw.readback !== undefined && { readback: raw.readback }),
    properties: record.properties ?? {},
    ...(raw.properties !== undefined && { resolvedProperties: raw.properties }),
    noEchoLeaves: record.noEchoLeaves,
    physicalId: record.physicalId,
    previous: record.observedMaskedLeaves,
    publicTokens,
    prior,
  });
  const previous = JSON.stringify(observedMaskedLeavesOf(record) ?? []);
  if (bag === observed && JSON.stringify(leaves) === previous) {
    if (leaves.length === 0 && record.observedMaskedLeaves !== undefined) {
      const next = { ...record };
      delete next.observedMaskedLeaves;
      return next;
    }
    return record;
  }
  // The bag `maskOffTemplateEchoes` returns is `observed` with leaves masked.
  const next = { ...record, observedProperties: bag };
  if (leaves.length > 0) next.observedMaskedLeaves = leaves;
  else delete next.observedMaskedLeaves;
  return next;
}
