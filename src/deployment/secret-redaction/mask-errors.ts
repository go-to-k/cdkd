import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import { logOnlyValuesOf, hasMaskableValues } from './log-only.js';
import { MIN_NEEDLE_LENGTH, maskMatchSpans, maskShortValues, printingNeedles } from './rules.js';

/**
 * Unlike the persist path, substring-masks mask-only values too: a partial mask in a log or error
 * is harmless.
 */
export function maskSecretsInText(text: string, secrets: RecordedSecretValues): string {
  const values = [...secrets.keys(), ...(logOnlyValuesOf.get(secrets) ?? [])];
  return maskShortValues(maskByValue(text, secrets), values, 'quoted', SECRET_MASK);
}

/** The part of `maskSecretsInText` that does not look at what surrounds a value. */
function maskByValue(text: string, secrets: RecordedSecretValues): string {
  const logOnly = logOnlyValuesOf.get(secrets);
  const noLogOnly = logOnly === undefined || logOnly.size === 0;
  if (secrets.size === 0 && noLogOnly) return text;
  if (text !== '' && (secrets.has(text) || logOnly?.has(text) === true)) return SECRET_MASK;
  return maskMatchSpans(
    text,
    printingNeedles(noLogOnly ? secrets.keys() : [...secrets.keys(), ...logOnly]),
    SECRET_MASK
  );
}

/** For detectors deciding what is persisted or sent, never for printed lines. */
export function maskRecordedSecretsInText(text: string, secrets: RecordedSecretValues): string {
  if (secrets.size === 0) return text;
  if (text !== '' && secrets.has(text)) return SECRET_MASK;
  return maskMatchSpans(text, substringNeedles(secrets.keys()), SECRET_MASK);
}

function substringNeedles(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((value) => value.length >= MIN_NEEDLE_LENGTH);
}

export const ERROR_CAUSE_MASK_MAX_DEPTH = 20;

/** Renderers must walk exactly this chain: links past the depth cap stay unmasked. */
export function errorCauseChain(root: Error): Error[] {
  const chain: Error[] = [];
  const seen = new Set<Error>();
  let current: unknown = root;
  while (
    current instanceof Error &&
    !seen.has(current) &&
    chain.length < ERROR_CAUSE_MASK_MAX_DEPTH
  ) {
    seen.add(current);
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function readStack(error: Error): string | undefined {
  try {
    const stack: unknown = (error as { stack?: unknown }).stack;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}

function maskDescriptorValue(
  descriptor: PropertyDescriptor,
  maskText: (text: string) => string
): PropertyDescriptor {
  if (!('value' in descriptor)) return descriptor;
  const value = maskErrorFieldValue(descriptor.value, maskText);
  return value === descriptor.value ? descriptor : { ...descriptor, value };
}

/**
 * Classifiers match these exactly, so string values stay verbatim; `logicalId` is left out because
 * a physical id can land there.
 */
const CLASSIFIER_IDENTIFIER_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'code',
  'Code',
  '__type',
  'ccErrorCode',
  'ccOperation',
]);

/** Check the descriptor shape too: a physical id can also end in `/auxiliary`. */
function isAuxiliaryAnchor(key: PropertyKey, descriptor: PropertyDescriptor): boolean {
  return (
    key === 'logicalId' &&
    descriptor.enumerable === false &&
    descriptor.writable === false &&
    typeof descriptor.value === 'string' &&
    descriptor.value.endsWith('/auxiliary')
  );
}

/**
 * Must match auxiliary-failure's `Symbol.for` key; kept unmasked so `--revert-failed` can delete
 * the resource by its `physicalId`.
 */
const CREATED_BEFORE_FAILURE_MARK = Symbol.for('cdkd.createdBeforeFailure');

function isCreatedBeforeFailureMark(key: PropertyKey, descriptor: PropertyDescriptor): boolean {
  return (
    key === CREATED_BEFORE_FAILURE_MARK &&
    descriptor.enumerable === false &&
    descriptor.writable === false &&
    typeof descriptor.value === 'object' &&
    descriptor.value !== null &&
    Object.isFrozen(descriptor.value)
  );
}

function isPlainContainer(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value)
    ? proto === Array.prototype
    : proto === Object.prototype || proto === null;
}

/** Each node is read once so a Proxy trap is not invoked again. */
interface FieldNode {
  proto: object | null;
  isArray: boolean;
  length: PropertyDescriptor | undefined;
  extensible: boolean;
  entries: Array<[PropertyKey, PropertyDescriptor]>;
}

function readFieldNode(node: object): FieldNode | undefined {
  try {
    if (!isPlainContainer(node)) return undefined;
    const entries: Array<[PropertyKey, PropertyDescriptor]> = [];
    for (const key of Reflect.ownKeys(node)) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor) entries.push([key, descriptor]);
    }
    const isArray = Array.isArray(node);
    return {
      proto: Object.getPrototypeOf(node) as object | null,
      isArray,
      length: isArray ? Object.getOwnPropertyDescriptor(node, 'length') : undefined,
      extensible: Object.isExtensible(node),
      entries,
    };
  } catch {
    return undefined;
  }
}

function maskErrorFieldValue(value: unknown, maskText: (text: string) => string): unknown {
  if (typeof value === 'string') return maskText(value);
  if (typeof value !== 'object' || value === null) return value;
  try {
    const nodes = new Map<object, FieldNode>();
    const seen = new Set<object>();
    let changed = false;
    let frontier: object[] = [value];
    for (let depth = 0; frontier.length > 0 && depth < ERROR_CAUSE_MASK_MAX_DEPTH; depth++) {
      const next: object[] = [];
      for (const node of frontier) {
        if (seen.has(node)) continue;
        seen.add(node);
        const read = readFieldNode(node);
        if (!read) continue;
        nodes.set(node, read);
        for (const [, descriptor] of read.entries) {
          if (!('value' in descriptor)) continue;
          const child: unknown = descriptor.value;
          if (typeof child === 'string') {
            if (!changed && maskText(child) !== child) changed = true;
          } else if (typeof child === 'object' && child !== null) {
            next.push(child);
          }
        }
      }
      frontier = next;
    }
    if (!changed) return value;
    const copies = new Map<object, object>();
    for (const [node, read] of nodes) {
      copies.set(
        node,
        read.isArray
          ? new Array<unknown>((read.length?.value as number | undefined) ?? 0)
          : (Object.create(read.proto) as object)
      );
    }
    for (const [node, read] of nodes) {
      const copy = copies.get(node)!;
      for (const [key, original] of read.entries) {
        if (key === 'length' && read.isArray) continue;
        const descriptor = { ...original };
        if ('value' in descriptor) {
          const child: unknown = descriptor.value;
          if (typeof child === 'string') descriptor.value = maskText(child);
          else if (typeof child === 'object' && child !== null && copies.has(child)) {
            descriptor.value = copies.get(child);
          }
        }
        Object.defineProperty(copy, key, descriptor);
      }
      if (read.length?.writable === false) {
        Object.defineProperty(copy, 'length', { writable: false });
      }
      if (!read.extensible) Object.preventExtensions(copy);
    }
    return copies.get(value) ?? value;
  } catch {
    return value;
  }
}

/**
 * Clone, never mutate: retry classifiers may still read the original. A non-Error `error` is
 * returned unmasked.
 */
export function maskSecretsInError<T>(
  error: T,
  secrets: RecordedSecretValues,
  extraMask?: (text: string) => string
): T {
  // Use `hasMaskableValues`, not `size`: a bag holding only log-only needles still needs masking.
  if (!(error instanceof Error) || (!hasMaskableValues(secrets) && !extraMask)) return error;
  const maskText = (text: string): string =>
    maskSecretsInText(extraMask ? extraMask(text) : text, secrets);
  const chain = errorCauseChain(error);
  let changed = false;
  const links = chain.map((link) => {
    const message = maskText(link.message);
    const stack = readStack(link);
    const maskedStack = typeof stack === 'string' ? maskText(stack) : undefined;
    const descriptors: Record<PropertyKey, PropertyDescriptor> = {};
    for (const key of Reflect.ownKeys(link)) {
      if (key === 'message' || key === 'cause' || key === 'stack') continue;
      const descriptor = Object.getOwnPropertyDescriptor(link, key);
      if (!descriptor) continue;
      descriptors[key] =
        (typeof key === 'string' &&
          CLASSIFIER_IDENTIFIER_FIELDS.has(key) &&
          typeof descriptor.value === 'string') ||
        isAuxiliaryAnchor(key, descriptor) ||
        isCreatedBeforeFailureMark(key, descriptor)
          ? descriptor
          : maskDescriptorValue(descriptor, maskText);
      if (descriptors[key] !== descriptor) changed = true;
    }
    let cause = Object.getOwnPropertyDescriptor(link, 'cause');
    if (cause && !('value' in cause && cause.value instanceof Error)) {
      const masked = maskDescriptorValue(cause, maskText);
      if (masked !== cause) changed = true;
      cause = masked;
    }
    if (message !== link.message || maskedStack !== stack) changed = true;
    return { message, stack: maskedStack, descriptors, cause };
  });
  if (!changed) return error;

  const clones = new Map<Error, Error>();
  for (const [i, original] of chain.entries()) {
    const { message, stack, descriptors } = links[i]!;
    const clone = Object.create(Object.getPrototypeOf(original) as object, descriptors) as Error;
    Object.defineProperty(clone, 'message', {
      value: message,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    // A copied V8 `stack` accessor reads undefined on a clone, so define a masked data copy.
    if (stack !== undefined) {
      Object.defineProperty(clone, 'stack', {
        value: stack,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    clones.set(original, clone);
  }
  for (const [i, original] of chain.entries()) {
    const causeDescriptor = links[i]!.cause;
    if (!causeDescriptor) continue;
    const clone = clones.get(original)!;
    const causeValue = (original as { cause?: unknown }).cause;
    const replacement = causeValue instanceof Error ? clones.get(causeValue) : undefined;
    Object.defineProperty(
      clone,
      'cause',
      replacement
        ? {
            value: replacement,
            writable: true,
            enumerable: causeDescriptor.enumerable === true,
            configurable: true,
          }
        : causeDescriptor
    );
  }
  return clones.get(error) as T;
}

/**
 * Per call: never cache on `this` (providers are singletons). Mask values before `JSON.stringify`,
 * as escaping defeats matching. A provider masks parts of a text and joins them, so this one leaves
 * a short value inside a text to the masker that prints or stores the whole.
 */
export type SecretMasker = (text: string) => string;

/** No empty-bag short-circuit here: values added after binding must still be masked. */
export function createSecretMasker(secrets: RecordedSecretValues): SecretMasker {
  return (text: string) => maskByValue(text, secrets);
}
