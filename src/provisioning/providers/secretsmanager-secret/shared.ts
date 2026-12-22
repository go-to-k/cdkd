import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
  configStringRefusal,
} from '../../config-shape.js';

/** JSON round-trip also normalizes null prototypes, which isDeepStrictEqual compares. */
export function asJson(value: unknown): unknown {
  return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
}

export function requireSecretStringShape(literal: unknown): string {
  if (typeof literal === 'string') return literal;
  const shape = literal === null ? 'null' : Array.isArray(literal) ? 'array' : typeof literal;
  throw new Error(`SecretString must be a string, got ${shape}`);
}

/**
 * CloudFormation refuses if a required class is emptied or the pool is empty; with
 * RequireEachIncludedType off, an emptied class is fine.
 */
export function generateCharset(config: Record<string, unknown>): {
  readonly required: readonly string[];
  readonly pool: string;
  readonly refusal?: string;
} {
  const PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_' + String.fromCharCode(0x60) + '{|}~';
  const off = (key: string): boolean => coerceCfnBoolean(config[key]) ?? false;
  const excluded = new Set((config['ExcludeCharacters'] as string | undefined) ?? '');
  const strip = (chars: string): string => [...chars].filter((c) => !excluded.has(c)).join('');
  const classes: ReadonlyArray<readonly [name: string, chars: string, switchKey: string]> = [
    ['uppercase', strip('ABCDEFGHIJKLMNOPQRSTUVWXYZ'), 'ExcludeUppercase'],
    ['lowercase', strip('abcdefghijklmnopqrstuvwxyz'), 'ExcludeLowercase'],
    ['number', strip('0123456789'), 'ExcludeNumbers'],
    ['punctuation', strip(PUNCTUATION), 'ExcludePunctuation'],
  ];
  const requireEach = coerceCfnBoolean(config['RequireEachIncludedType']) ?? true;
  const included = classes.filter(([, , switchKey]) => !off(switchKey));
  const required: string[] = [];
  if (requireEach) {
    for (const [name, chars, switchKey] of included) {
      if (chars.length === 0) {
        return {
          required: [],
          pool: '',
          refusal: `all characters of the ${name} type have been excluded while RequireEachIncludedType requires one (exclude the type with ${switchKey} instead)`,
        };
      }
      required.push(chars);
    }
  }
  const space =
    (coerceCfnBoolean(config['IncludeSpace']) ?? false) && !excluded.has(' ') ? ' ' : '';
  const pool = included.map(([, chars]) => chars).join('') + space;
  if (pool.length === 0) {
    return {
      required: [],
      pool: '',
      refusal: 'all characters have been excluded from selection, so no password can be generated',
    };
  }
  const length = coerceCfnInteger(config['PasswordLength']) ?? 32;
  if (required.length > length) {
    return {
      required: [],
      pool: '',
      refusal: `PasswordLength ${length} is too short for the ${required.length} character types RequireEachIncludedType requires`,
    };
  }
  return { required, pool };
}

export function randomIndex(n: number): number {
  // Must throw on an empty range: with n=0 the rejection loop never ends.
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`randomIndex: range must be a positive integer (got ${n})`);
  }
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const draw = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(draw);
    if (draw[0]! < limit) return draw[0]! % n;
  }
}

/** Refusal messages name shapes only, never values: the template can carry a secret. */
export function generateMemberRefusal(config: Record<string, unknown>): string | undefined {
  const P = 'AWS::SecretsManager::Secret GenerateSecretString';
  const shape =
    configIntegerRefusal(config, 'PasswordLength', P, 1, 4096) ??
    configBooleanRefusal(config, 'ExcludeUppercase', P) ??
    configBooleanRefusal(config, 'ExcludeLowercase', P) ??
    configBooleanRefusal(config, 'ExcludeNumbers', P) ??
    configBooleanRefusal(config, 'ExcludePunctuation', P) ??
    configBooleanRefusal(config, 'IncludeSpace', P) ??
    configBooleanRefusal(config, 'RequireEachIncludedType', P) ??
    // A blank fallback lets a declared '' pass; the 'required' fallback is never used, it only
    // makes blank values refuse.
    configStringRefusal(config, 'ExcludeCharacters', '', P) ??
    configStringRefusal(config, 'GenerateStringKey', 'required', P) ??
    configStringRefusal(config, 'SecretStringTemplate', 'required', P);
  if (shape !== undefined) return shape;
  const charset = generateCharset(config);
  if (charset.refusal !== undefined) return `${P}: ${charset.refusal}`;
  const key = config['GenerateStringKey'];
  const template = config['SecretStringTemplate'];
  if (key === undefined && template === undefined) return undefined;
  if (key === undefined || template === undefined) {
    return `${P}.GenerateStringKey and ${P}.SecretStringTemplate must be declared together (got only ${key === undefined ? 'SecretStringTemplate' : 'GenerateStringKey'})`;
  }
  if (key === '__proto__') {
    return `${P}.GenerateStringKey must not be __proto__ (the password would be written to the prototype, not the document)`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(template as string);
  } catch {
    return `${P}.SecretStringTemplate must be a JSON object (got a string that does not parse as JSON)`;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return `${P}.SecretStringTemplate must be a JSON object (got JSON that is not an object)`;
  }
  return undefined;
}
