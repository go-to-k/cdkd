/**
 * Pass only the DESIRED side to these guards: refusing a malformed previous value from state would
 * fail every later deploy, with no template-side fix.
 */

export function readConfigString(
  container: unknown,
  key: string,
  fallback: string,
  containerPath: string,
  options?: ConfigStringOptions
): string {
  if (container === undefined || container === null) return fallback;

  if (!isPlainObject(container) || isUnresolvedIntrinsicContainer(container)) {
    const detail = malformedShapeDetail(container);

    if (options?.onUnusable) {
      const named = fallback === '' ? '' : ` (${fallback})`;
      options.onUnusable(
        `${containerPath} must be an object ${detail}. Treating the block as empty, ` +
          `so this read of ${containerPath}.${key} falls back to its default${named}; ` +
          `the same value is REFUSED on a template-path create.`
      );
      return fallback;
    }

    throw new Error(`${containerPath} must be an object ${detail}`);
  }

  return requireConfigString(container[key], fallback, `${containerPath}.${key}`, options);
}

export interface ConfigStringOptions {
  /**
   * CloudFormation coerces scalars (unquoted YAML `IpProtocol: -1` is a number); enable only where
   * a number is legitimate, not for enums.
   */
  coerceNumber?: boolean;

  /**
   * For UPDATE and state-replay paths: the desired bag can be an old state record, so throwing
   * would make the resource un-rollbackable.
   */
  onUnusable?: (message: string) => void;
}

export function requireConfigString(
  value: unknown,
  fallback: string,
  path: string,
  options?: ConfigStringOptions
): string {
  const refusal = configValueRefusal(value, fallback, path, options);

  if (refusal === undefined) {
    if (value === undefined) return fallback;
    if (typeof value === 'number') return String(value);
    return value as string;
  }

  const named = fallback === '' ? '' : ` (${fallback})`;

  if (options?.onUnusable) {
    options.onUnusable(
      `${refusal}. This read falls back to the ` +
        `default${named}; the same value is REFUSED on a template-path create.`
    );
    return fallback;
  }

  throw new Error(`${refusal}. Omit the field entirely to use the default${named}`);
}

/**
 * create() also replays state records (rollback reverse-replacement), so it needs this downgrade
 * too.
 */
export function replayWarn(
  logger: { warn: (message: string) => void },
  context?: { replayingState?: boolean }
): ConfigStringOptions {
  return context?.replayingState === true ? { onUnusable: (message) => logger.warn(message) } : {};
}

export type ConfigArrayOptions = Pick<ConfigStringOptions, 'onUnusable'>;

export function requireConfigArray(value: unknown, path: string): Array<Record<string, unknown>>;
export function requireConfigArray(
  value: unknown,
  path: string,
  options: ConfigArrayOptions
): Array<Record<string, unknown>> | undefined;
export function requireConfigArray(
  value: unknown,
  path: string,
  options?: ConfigArrayOptions
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) {
    const detail = malformedShapeDetail(value);

    if (options?.onUnusable) {
      options.onUnusable(
        `${path} must be an array ${detail}. Leaving this configuration ` +
          `unapplied here; the same value is REFUSED on a template-path create.`
      );
      return undefined;
    }

    throw new Error(`${path} must be an array ${detail}`);
  }
  return value as Array<Record<string, unknown>>;
}

export type ConfigObjectOptions = Pick<ConfigStringOptions, 'onUnusable'>;

export function requireConfigObject(value: unknown, path: string): Record<string, unknown>;
export function requireConfigObject(
  value: unknown,
  path: string,
  options: ConfigObjectOptions
): Record<string, unknown> | undefined;
export function requireConfigObject(
  value: unknown,
  path: string,
  options?: ConfigObjectOptions
): Record<string, unknown> | undefined {
  if (!isPlainObject(value) || isUnresolvedIntrinsicContainer(value)) {
    const detail = malformedShapeDetail(value);

    if (options?.onUnusable) {
      options.onUnusable(
        `${path} must be an object ${detail}. Leaving this configuration ` +
          `unapplied here; the same value is REFUSED on a template-path create.`
      );
      return undefined;
    }

    throw new Error(`${path} must be an object ${detail}`);
  }
  return value;
}

export function configStringRefusal(
  container: unknown,
  key: string,
  fallback: string,
  containerPath: string,
  options?: ConfigStringOptions
): string | undefined {
  if (container === undefined || container === null) return undefined;
  if (!isPlainObject(container) || isUnresolvedIntrinsicContainer(container)) {
    return `${containerPath} must be an object ${malformedShapeDetail(container)}`;
  }
  return configValueRefusal(container[key], fallback, `${containerPath}.${key}`, options);
}

/**
 * Case-insensitive on purpose: for S3 EventBridgeConfiguration "not false" enables, so an unread
 * 'False' would turn delivery on.
 */
export function coerceCfnBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lowered = value.toLowerCase();
    if (lowered === 'true') return true;
    if (lowered === 'false') return false;
  }
  return undefined;
}

export function configBooleanRefusal(
  container: unknown,
  key: string,
  containerPath: string
): string | undefined {
  if (container === undefined || container === null) return undefined;
  if (!isPlainObject(container) || isUnresolvedIntrinsicContainer(container)) {
    return `${containerPath} must be an object ${malformedShapeDetail(container)}`;
  }
  const value = container[key];
  if (value === undefined) return undefined;
  if (coerceCfnBoolean(value) !== undefined) return undefined;
  return `${containerPath}.${key} must be a boolean ${malformedShapeDetail(value)}`;
}

/**
 * Matches CloudFormation's Integer grammar: "+12" and "007" pass, " 12 " and "1e1" fail, so do not
 * loosen to Number().
 */
export function coerceCfnInteger(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function configIntegerRefusal(
  container: unknown,
  key: string,
  containerPath: string,
  min: number,
  max?: number
): string | undefined {
  if (container === undefined || container === null) return undefined;
  if (!isPlainObject(container) || isUnresolvedIntrinsicContainer(container)) {
    return `${containerPath} must be an object ${malformedShapeDetail(container)}`;
  }
  const value = container[key];
  if (value === undefined) return undefined;
  const n = coerceCfnInteger(value);
  if (n !== undefined && n >= min && (max === undefined || n <= max)) return undefined;
  const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
  return `${containerPath}.${key} must be an integer ${range} ${malformedShapeDetail(value)}`;
}

function configValueRefusal(
  value: unknown,
  fallback: string,
  path: string,
  options?: ConfigStringOptions
): string | undefined {
  if (value === undefined) return undefined;
  if (fallback === '' && typeof value === 'string') return undefined;
  if (options?.coerceNumber === true && typeof value === 'number' && Number.isFinite(value)) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return `${path} must be a non-empty string ${malformedShapeDetail(value)}`;
  }
  return undefined;
}

function malformedShapeDetail(value: unknown): string {
  if (isPlainObject(value) && isUnresolvedIntrinsicContainer(value)) {
    return `(got ${describe(value)} — nothing substituted it before this call)`;
  }
  return (
    `(got ${describe(value)}) — check for an unresolved intrinsic or a ` +
    `mis-nested template value`
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NAMEABLE_INTRINSIC_KEYS: ReadonlySet<string> = new Set([
  'Ref',
  'Fn::Base64',
  'Fn::Cidr',
  'Fn::FindInMap',
  'Fn::GetAZs',
  'Fn::GetAtt',
  'Fn::GetStackOutput',
  'Fn::If',
  'Fn::ImportValue',
  'Fn::Join',
  'Fn::Select',
  'Fn::Split',
  'Fn::Sub',
  'Fn::Transform',
]);

/**
 * An intrinsic passes isPlainObject and would index to the fallback, so every container gate must
 * test this too.
 */
function isUnresolvedIntrinsicContainer(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return value.trim() === '' ? 'a blank string' : 'a string';
  // Never interpolate arguments (may hold secrets) or unknown keys: substring retry classifiers
  // read this message.
  if (isPlainObject(value) && isUnresolvedIntrinsicContainer(value)) {
    const key = Object.keys(value)[0]!;
    return NAMEABLE_INTRINSIC_KEYS.has(key)
      ? `an unresolved ${key} intrinsic`
      : 'an unresolved intrinsic';
  }
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}
