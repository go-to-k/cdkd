import {
  addDerivedSecretText,
  derivedSecretTextOf,
  hasSecretStamps,
  isPublicPiece,
  secretEchoOf,
  secretReferencesConsumedBy,
} from './consumed-references.js';
import { dynamicReferenceSpans, dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import {
  SECRET_MASK,
  isTrimmedAlias,
  resolvedPlaintextOf,
  type RecordedSecretValues,
} from './pairs.js';
import { MIN_NEEDLE_LENGTH, isSingleDynamicReferenceToken } from './rules.js';
import {
  isMarkedCoordinate,
  maskedLeafCoordinatesOf,
  noEchoLeavesOf,
  readsNoEchoSource,
  valueAtCoordinate,
} from './noecho-leaves.js';
import { carriesHeldReference } from './held-lists.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { holdsHiddenText, holdsMaskLeaf } from './recorded-secrecy.js';
import { selectedIndex } from './repeated-property.js';

/**
 * Secret-derived text is found by provenance (resolver stamps), never by value: a transformed
 * secret matches no recorded plaintext.
 */
export type SecretOperandRole = 'carries' | 'transforms';

export const SECRET_OPERAND_ROLES: Readonly<Record<string, SecretOperandRole>> = {
  Ref: 'carries',
  'Fn::GetAtt': 'carries',
  'Fn::Join': 'carries',
  'Fn::Sub': 'carries',
  'Fn::If': 'carries',
  'Fn::Select': 'carries',
  'Fn::ImportValue': 'carries',
  'Fn::GetStackOutput': 'carries',
  'Fn::Split': 'transforms',
  'Fn::Base64': 'transforms',
  'Fn::FindInMap': 'transforms',
  'Fn::GetAZs': 'transforms',
  'Fn::Cidr': 'transforms',
  'Fn::Equals': 'transforms',
  'Fn::And': 'transforms',
  'Fn::Or': 'transforms',
  'Fn::Not': 'transforms',
  Condition: 'carries',
};

function intrinsicKeyOf(value: object): string | undefined {
  return dispatchedIntrinsicKeyOf(value);
}

/** A call around the read is marked too, but holds it only where it selects that element. */
function readsMaskedEcho(node: unknown, secrets: RecordedSecretValues): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => readsMaskedEcho(item, secrets));
  const echo = secretEchoOf(secrets, node);
  if (echo?.direct === true && echo.masked && echo.repeats) return true;
  const args = (node as Record<string, unknown>)['Fn::Select'];
  const at = Array.isArray(args) ? selectedIndex(args) : undefined;
  if (at !== undefined) return readsMaskedEcho((args as unknown[][])[1]![at], secrets);
  return Object.values(node).some((child) => readsMaskedEcho(child, secrets));
}

export function derivesTransformedSecret(source: unknown, secrets: RecordedSecretValues): boolean {
  if (!hasSecretStamps(secrets)) return false;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return false;
  if (intrinsicKeyOf(source) === undefined) return false;
  if (isPublicPiece(secrets, source)) return false;
  if (secretEchoOf(secrets, source)?.masked === true && readsMaskedEcho(source, secrets)) {
    return true;
  }
  const seen = new Set<object>();
  const walk = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some(walk);
    if (isPublicPiece(secrets, node)) return false;
    const key = intrinsicKeyOf(node);
    if (
      key !== undefined &&
      Object.hasOwn(SECRET_OPERAND_ROLES, key) &&
      SECRET_OPERAND_ROLES[key] === 'transforms' &&
      (secretReferencesConsumedBy(secrets, node).size > 0 ||
        secretEchoOf(secrets, node) !== undefined) &&
      !((key === 'Fn::FindInMap' || key === 'Fn::Split') && carriesHeldReference(node, secrets))
    ) {
      return true;
    }
    return Object.values(node).some(walk);
  };
  return walk(source);
}

/** The secret references that the masked properties of `stored` were made from. */
export function maskedReferenceTokens(
  templateProps: Readonly<Record<string, unknown>>,
  stored: unknown,
  secrets: RecordedSecretValues
): Set<string> {
  const out = new Set<string>();
  if (!holdsHiddenText(stored)) return out;
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    for (const token of secretReferencesConsumedBy(secrets, node)) out.add(token);
    Object.values(node).forEach(walk);
  };
  for (const [key, value] of Object.entries((stored ?? {}) as Record<string, unknown>)) {
    if (Object.hasOwn(templateProps, key) && holdsMaskLeaf(value)) walk(templateProps[key]);
  }
  return out;
}

export function holdsDerivedSecret(node: unknown, secrets: RecordedSecretValues): boolean {
  if (!hasSecretStamps(secrets)) return false;
  const walk = (n: unknown): boolean => {
    if (n === null || typeof n !== 'object') return false;
    if (Array.isArray(n)) return n.some(walk);
    if (intrinsicKeyOf(n) !== undefined) return derivesTransformedSecret(n, secrets);
    return Object.values(n).some(walk);
  };
  return walk(node);
}

const SECRET_TEXT_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Split', 'Fn::Base64']);

const PUBLIC_DOMAIN_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::GetAZs',
  'Fn::Cidr',
  'Fn::FindInMap',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
]);

/**
 * Record only the outermost result and match by equality: intermediate pieces or containment would
 * mask public leaves holding words like `admin`.
 */
export function recordDerivedSecretText(
  node: object,
  result: unknown,
  secrets: RecordedSecretValues,
  outermost: boolean,
  noEchoParameters: () => ReadonlyMap<string, readonly string[]> = () => new Map(),
  template?: object,
  publicInputs: () => readonly string[] = () => []
): void {
  if (!outermost) return;
  const stamped = hasSecretStamps(secrets);
  const noEcho = noEchoParameters();
  if (!stamped && noEcho.size === 0) return;
  const noEchoNames = new Set(noEcho.keys());
  const readsNoEcho = (n: object): boolean =>
    noEchoNames.size > 0 && readsNoEchoSource(n, { parameters: noEchoNames });
  const echo = secretEchoOf(secrets, node);
  const echoed = [...(echo?.derived ?? []), ...(echo?.whole ?? [])];
  if (
    echoed.length === 0 &&
    secretReferencesConsumedBy(secrets, node).size === 0 &&
    !readsNoEcho(node)
  ) {
    return;
  }
  if (!secretTextWalk(secrets, noEchoNames, undefined).derived(node)) return;
  const plaintexts: Array<string | undefined> = [];
  const walkStamps = (n: unknown): void => {
    if (n === null || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walkStamps);
    for (const token of secretReferencesConsumedBy(secrets, n)) {
      plaintexts.push(resolvedPlaintextOf(secrets, token));
    }
  };
  walkStamps(node);
  if (readsNoEcho(node)) plaintexts.push(...[...noEcho.values()].flat());
  const encodes = containsIntrinsic(node, 'Fn::Base64');
  const carriesSecretText = (leaf: string): boolean =>
    encodes ||
    echoed.some(
      (text) => text.includes(leaf) || leaf.includes(text) || sharesFloorRun(leaf, text)
    ) ||
    plaintexts.some(
      (plaintext) =>
        plaintext === undefined || plaintext.includes(leaf) || sharesFloorRun(leaf, plaintext)
    );
  // Template literals and public parameter values are never needles, or that public text gets
  // masked wherever it stands.
  const own = templateLiteralsOf(node);
  const literals = [
    ...own,
    ...(template === undefined ? [] : wholeTemplateLiteralsOf(template)),
    ...publicInputs(),
  ];
  // The author hid this value, so the same text elsewhere in the template does not make it public.
  const hidden = [
    ...(readsNoEcho(node) ? [...noEcho.values()].flat() : []),
    ...(echo?.derived ?? []),
  ];
  const isPublicText = (text: string): boolean =>
    (hidden.some((secret) => secret.includes(text)) ? own : literals).some((literal) =>
      literal.includes(text)
    );
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (
        value.length >= MIN_NEEDLE_LENGTH &&
        dynamicReferenceTokens(value).length === 0 &&
        !isPublicText(value) &&
        !plaintexts.includes(value) &&
        carriesSecretText(value)
      ) {
        addDerivedSecretText(secrets, value);
      }
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(result);
}

function containsIntrinsic(node: unknown, key: string): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => containsIntrinsic(n, key));
  if (intrinsicKeyOf(node) === key) return true;
  return Object.values(node).some((n) => containsIntrinsic(n, key));
}

function wholeTemplateLiteralsOf(template: object): readonly string[] {
  const known = literalsByTemplate.get(template);
  if (known !== undefined) return known;
  const literals = templateLiteralsOf(template);
  literalsByTemplate.set(template, literals);
  return literals;
}

const literalsByTemplate = new WeakMap<object, readonly string[]>();

function templateLiteralsOf(node: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      let cursor = 0;
      for (const span of dynamicReferenceSpans(value)) {
        out.push(value.slice(cursor, span.start));
        cursor = span.end;
      }
      out.push(value.slice(cursor));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(node);
  return out.filter((text) => text !== '');
}

function sharesFloorRun(text: string, secret: string): boolean {
  for (let i = 0; i + MIN_NEEDLE_LENGTH <= secret.length; i++) {
    if (text.includes(secret.slice(i, i + MIN_NEEDLE_LENGTH))) return true;
  }
  return false;
}

interface RenderedLeaf {
  text: string;
  /** Where in `text` a whole reference stood: the record names what it holds. */
  references: Array<[start: number, end: number]>;
}

/**
 * Value arms run first, so an echo may already hold tokens: this renders them back to plaintext
 * for a comparison.
 */
function tokenRenderer(secrets: RecordedSecretValues): (leaf: string) => RenderedLeaf {
  const plaintextOf = new Map<string, string>();
  for (const [plaintext, expression] of secrets) {
    // A trimmed alias names the same expression: render it back to the plaintext it stands for.
    if (expression !== SECRET_MASK && !isTrimmedAlias(secrets, plaintext, expression)) {
      plaintextOf.set(expression, plaintext);
    }
  }
  return (leaf) => {
    const references: RenderedLeaf['references'] = [];
    let text = '';
    let cursor = 0;
    for (const span of dynamicReferenceSpans(leaf)) {
      const token = leaf.slice(span.start, span.end);
      text += leaf.slice(cursor, span.start);
      const start = text.length;
      text += plaintextOf.get(token) ?? token;
      references.push([start, text.length]);
      cursor = span.end;
    }
    return { text: text + leaf.slice(cursor), references };
  };
}

export function flattenDerivedSecretText<T>(value: T, secrets: RecordedSecretValues): T {
  const texts = derivedSecretTextOf(secrets);
  if (texts.size === 0) return value;
  const rendered = tokenRenderer(secrets);
  const holds = (leaf: string): boolean =>
    leaf !== SECRET_MASK &&
    !isSingleDynamicReferenceToken(leaf) &&
    (texts.has(leaf) || texts.has(rendered(leaf).text));
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return holds(node) ? SECRET_MASK : node;
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = node.map(walk);
      return out.some((item, i) => item !== node[i]) ? out : node;
    }
    if (!isPlainRecord(node)) return node;
    let out: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(node)) {
      const next = walk(child);
      if (next === child) continue;
      out ??= Object.assign(Object.create(null) as Record<string, unknown>, node);
      out[key] = next;
    }
    return out ?? node;
  };
  return walk(value) as T;
}

const ARN_FRAME = /^arn:[^:]*:[^:]*:[^:]*:[^:]*:/;

/**
 * Whether a resource composed `text` around a piece of a secret it was sent. A piece inside its
 * physical id is part of its public name.
 */
export function holdsDerivedPiece(
  text: string,
  secrets: RecordedSecretValues,
  physicalIds: readonly unknown[],
  references: RenderedLeaf['references'] = []
): boolean {
  const texts = derivedSecretTextOf(secrets);
  if (texts.size === 0 || text === SECRET_MASK) return false;
  const ids = physicalIds.flatMap((id) => (typeof id === 'string' ? [id.toLowerCase()] : []));
  const frame = ARN_FRAME.exec(text)?.[0].length ?? 0;
  const outsideReferences = (piece: string): boolean => {
    for (let at = text.indexOf(piece, frame); at >= 0; at = text.indexOf(piece, at + 1)) {
      if (!references.some(([start, end]) => start <= at && at + piece.length <= end)) return true;
    }
    return false;
  };
  return [...texts].some(
    (piece) =>
      piece.length >= MIN_NEEDLE_LENGTH &&
      outsideReferences(piece) &&
      !ids.some((id) => id.includes(piece.toLowerCase()))
  );
}

/** Masks each leaf AWS composed around a piece of a secret. */
export function flattenComposedSecretText<T>(
  value: T,
  secrets: RecordedSecretValues,
  physicalIds: readonly unknown[]
): T {
  if (derivedSecretTextOf(secrets).size === 0) return value;
  const rendered = tokenRenderer(secrets);
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const { text, references } = rendered(node);
      return holdsDerivedPiece(node, secrets, physicalIds) ||
        (references.length > 0 && holdsDerivedPiece(text, secrets, physicalIds, references))
        ? SECRET_MASK
        : node;
    }
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = node.map(walk);
      return out.some((item, i) => item !== node[i]) ? out : node;
    }
    const entries = Object.entries(node).map(([key, child]) => [key, walk(child)] as const);
    return entries.some(([key, child]) => child !== (node as Record<string, unknown>)[key])
      ? Object.fromEntries(entries)
      : node;
  };
  return walk(value) as T;
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const CROSS_STACK_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::ImportValue',
  'Fn::GetStackOutput',
]);

function readsAnotherStack(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(readsAnotherStack);
  const key = intrinsicKeyOf(node);
  if (key !== undefined && CROSS_STACK_INTRINSICS.has(key)) return true;
  return Object.values(node).some(readsAnotherStack);
}

/** An imported secret has no expression to store, so its position holds only the mask. */
function importedSecretCoordinates(
  node: object,
  value: unknown,
  secrets: RecordedSecretValues,
  path: (string | number)[]
): (string | number)[][] {
  const masked = [...secrets].flatMap(([text, to]) => (to === SECRET_MASK ? [text] : []));
  if (masked.length === 0 || !readsAnotherStack(node)) return [];
  const out: (string | number)[][] = [];
  const walk = (at: unknown, here: (string | number)[]): void => {
    if (typeof at === 'string') {
      if (masked.some((plaintext) => at.includes(plaintext))) out.push(here);
    } else if (Array.isArray(at)) {
      at.forEach((item, i) => walk(item, [...here, i]));
    } else if (at !== null && typeof at === 'object') {
      for (const [key, child] of Object.entries(at)) walk(child, [...here, key]);
    }
  };
  walk(value, path);
  return out;
}

export function derivedSecretCoordinatesOf(
  template: unknown,
  resolved: unknown,
  secrets: RecordedSecretValues
): (string | number)[][] {
  const out: (string | number)[][] = [];
  if (secrets.size === 0 && !hasSecretStamps(secrets)) return out;
  const walk = (node: unknown, bag: unknown, path: (string | number)[]): void => {
    if (node === null || typeof node !== 'object' || bag === undefined) return;
    if (Array.isArray(node)) {
      if (Array.isArray(bag) && bag.length === node.length) {
        node.forEach((element, i) => walk(element, bag[i], [...path, i]));
      } else if (node.some((element) => holdsDerivedSecret(element, secrets))) {
        out.push(path);
      } else {
        out.push(...importedSecretCoordinates(node, bag, secrets, path));
      }
      return;
    }
    if (intrinsicKeyOf(node) !== undefined) {
      if (derivesTransformedSecret(node, secrets)) out.push(path);
      else out.push(...importedSecretCoordinates(node, bag, secrets, path));
      return;
    }
    if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return;
    for (const [key, child] of Object.entries(node)) {
      if (Object.hasOwn(bag, key))
        walk(child, (bag as Record<string, unknown>)[key], [...path, key]);
    }
  };
  walk(template, resolved, []);
  return out.filter((coordinate) => coordinate.length > 0);
}

export function derivedSecretLeavesOf(record: {
  derivedSecretLeaves?: unknown;
}): (string | number)[][] | undefined {
  const field = record.derivedSecretLeaves;
  if (!Array.isArray(field)) return undefined;
  const ok = field.every(
    (coordinate) =>
      Array.isArray(coordinate) &&
      coordinate.every((segment) => typeof segment === 'string' || typeof segment === 'number')
  );
  return ok ? (field as (string | number)[][]) : undefined;
}

/** Positions in `properties` stored as `***` that the record's own lists do not name. */
export function unlistedMaskedLeavesOf(record: {
  properties?: unknown;
  noEchoLeaves?: unknown;
  derivedSecretLeaves?: unknown;
}): (string | number)[][] {
  const listed = [...(noEchoLeavesOf(record) ?? []), ...(derivedSecretLeavesOf(record) ?? [])];
  return maskedLeafCoordinatesOf(record.properties)
    .filter((coordinate) => coordinate.length > 0 && !isMarkedCoordinate(coordinate, listed))
    .map((coordinate) => [...coordinate]);
}

/**
 * Lists in `derivedSecretLeaves` each position `after` masks and `before` did not, whatever masked
 * it, so `cdkd drift` knows not to compare it. A `***` in `before` is the template's own text, or a
 * mask an older record left unlisted.
 */
export function withAddedMasksListed<
  T extends {
    properties?: unknown;
    noEchoLeaves?: unknown;
    derivedSecretLeaves?: (string | number)[][] | undefined;
  },
>(before: { properties?: unknown }, after: T): T {
  if (!holdsHiddenText(after.properties)) return after;
  const added = unlistedMaskedLeavesOf(after).filter(
    (coordinate) => valueAtCoordinate(before.properties, coordinate) !== SECRET_MASK
  );
  if (added.length === 0) return after;
  return { ...after, derivedSecretLeaves: [...(derivedSecretLeavesOf(after) ?? []), ...added] };
}

function secretTextWalk(
  secrets: RecordedSecretValues | undefined,
  noEchoParameters: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  tokens = true
): { carries: (node: unknown) => boolean; derived: (node: unknown) => boolean } {
  const consumedSecret = (owner: object | undefined, text: string): boolean =>
    tokens &&
    owner !== undefined &&
    secrets !== undefined &&
    dynamicReferenceTokens(text).some((token) =>
      secretReferencesConsumedBy(secrets, owner).has(token)
    );
  const branches = (args: unknown): unknown[] => {
    if (!Array.isArray(args) || args.length !== 3) return [args];
    const name = args[0];
    const verdict =
      typeof name === 'string' && conditions !== undefined && Object.hasOwn(conditions, name)
        ? conditions[name]
        : undefined;
    return verdict === undefined ? [args[1], args[2]] : [verdict ? args[1] : args[2]];
  };
  const defaultValue = (args: unknown): unknown => {
    const options = Array.isArray(args) ? args[3] : undefined;
    return options !== null && typeof options === 'object'
      ? (options as Record<string, unknown>)['DefaultValue']
      : undefined;
  };
  const subParts = (args: unknown): { text: unknown; bound: Record<string, unknown> } => {
    const [text, variables] = Array.isArray(args) ? args : [args, undefined];
    const bound =
      variables !== null && typeof variables === 'object' && !Array.isArray(variables)
        ? (variables as Record<string, unknown>)
        : {};
    return { text, bound };
  };
  const childCalls = (value: unknown, into: object[] = []): object[] => {
    if (value === null || typeof value !== 'object') return into;
    if (Array.isArray(value)) {
      for (const item of value) childCalls(item, into);
      return into;
    }
    if (intrinsicKeyOf(value) !== undefined) into.push(value);
    else for (const item of Object.values(value)) childCalls(item, into);
    return into;
  };
  // A Join/Sub can assemble a `{{resolve:...}}` token (CDK `secretValue`), so it is no template
  // string; the joining call consumes it.
  const consumesDirectly = (n: object, args: unknown): boolean => {
    if (secrets === undefined || !tokens) return false;
    const own = secretReferencesConsumedBy(secrets, n);
    if (own.size === 0) return false;
    const beneath = new Set<string>();
    for (const call of childCalls(args)) {
      for (const token of secretReferencesConsumedBy(secrets, call)) beneath.add(token);
    }
    return [...own].some((token) => !beneath.has(token));
  };
  const walk = (n: unknown, owner: object | undefined, mode: 'carries' | 'derived'): boolean => {
    if (typeof n === 'string') return mode === 'carries' && consumedSecret(owner, n);
    if (n === null || typeof n !== 'object') return false;
    if (Array.isArray(n)) return n.some((m) => walk(m, owner, mode));
    const key = intrinsicKeyOf(n);
    const record = n as Record<string, unknown>;
    if (key === undefined) return Object.values(record).some((m) => walk(m, owner, mode));
    const args = record[key];
    const echo = secrets === undefined ? undefined : secretEchoOf(secrets, n);
    if (echo?.direct === true && (echo.masked || (mode === 'carries' && tokens))) return true;
    if (
      mode === 'carries' &&
      (key === 'Fn::Join' || key === 'Fn::Sub') &&
      consumesDirectly(n, args)
    ) {
      return true;
    }
    if (SECRET_TEXT_INTRINSICS.has(key)) {
      const operand = key === 'Fn::Split' && Array.isArray(args) ? args[1] : args;
      return walk(operand, n, 'carries') || walk(operand, n, mode);
    }
    switch (key) {
      case 'Ref':
        return mode === 'carries' && typeof args === 'string' && noEchoParameters.has(args);
      case 'Fn::GetAtt':
      case 'Condition':
      case 'Fn::ImportValue':
      case 'Fn::GetStackOutput':
        return false;
      case 'Fn::FindInMap':
        return walk(defaultValue(args), n, mode);
      case 'Fn::If':
        return branches(args).some((branch) => walk(branch, n, mode));
      case 'Fn::Select': {
        const [index, list] = Array.isArray(args) ? args : [undefined, undefined];
        const at =
          typeof index === 'number' ? index : typeof index === 'string' ? Number(index) : NaN;
        if (Array.isArray(list) && Number.isInteger(at) && at >= 0 && at < list.length) {
          return walk(list[at], n, mode);
        }
        return walk(args, n, mode);
      }
      case 'Fn::Sub': {
        const { text, bound } = subParts(args);
        if (mode === 'carries' && typeof text === 'string') {
          if (consumedSecret(n, text)) return true;
          for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
            const name = match[1]!.trim();
            if (!Object.hasOwn(bound, name) && noEchoParameters.has(name)) return true;
          }
        }
        return Object.values(bound).some((m) => walk(m, n, mode));
      }
      default:
        if (PUBLIC_DOMAIN_INTRINSICS.has(key)) return false;
        return walk(args, n, mode);
    }
  };
  return {
    carries: (node) => walk(node, undefined, 'carries'),
    derived: (node) => walk(node, undefined, 'derived'),
  };
}

export function valueCarriesSecretText(
  node: unknown,
  secrets: RecordedSecretValues | undefined,
  noEchoParameters: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  const walk = secretTextWalk(secrets, noEchoParameters, conditions);
  return (
    secretTextWalk(secrets, noEchoParameters, conditions, false).carries(node) || walk.derived(node)
  );
}
