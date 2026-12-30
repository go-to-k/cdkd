import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, Scalar } from 'yaml';
import type { Node } from 'yaml';

const NULL_TEXT = /^(?:~|null|Null|NULL|)$/;
const TRUE_TEXT = /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const FALSE_TEXT = /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const INTEGER_TEXT =
  /^([-+]?)(?:0b(_*[01][01_]*)|0x(_*[\da-fA-F][\da-fA-F_]*)|0([0-7_]+)|(0|[1-9][\d_]*))$/;
const FLOAT_TEXT =
  /^[-+]?(?:\d[\d_]*\.[\d_]*(?:[eE][-+]?\d+)?|\d[\d_]*[eE][-+]?\d+|\.\d[\d_]*(?:[eE][-+]?\d+)?)$/;
const NON_FINITE_TEXT = /^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const FLOAT_TAG = 'tag:yaml.org,2002:float';
const TYPED_TAG = /^tag:yaml\.org,2002:(?:int|float|bool)$/;

// Commented JSON, or JSON that lacks a comma, still parses as YAML: the text up to the next member
// becomes one plain scalar.
const SWALLOWED_TEXT = /(?:^|\s)\/(?:\/|\*[^]*\*\/)|[\r\n]\s*"|\s"[^"]*"\s*:/;
// In a file that is one `{ }`, meant as JSON, no text outside quotes holds these.
const NOT_IN_JSON = /\s|\/\*|(?<!:)\/\//;

/** Its message holds a position and never the text: substituted values can be secrets. */
export class DefinitionYamlError extends Error {}

export interface ConvertedDefinition {
  readonly json: string;
  readonly aliasLines: readonly number[];
  /** Lines where a comment or a missing comma made JSON-like text part of a value or key. */
  readonly swallowedLines: readonly number[];
}

function integerJson(text: string): string | undefined {
  const match = INTEGER_TEXT.exec(text);
  if (match === null) return undefined;
  const [, sign, binary, hex, octal, decimal] = match;
  const digits = (value: string): string => value.replaceAll('_', '');
  let magnitude: bigint;
  if (binary !== undefined) magnitude = BigInt(`0b${digits(binary)}`);
  else if (hex !== undefined) magnitude = BigInt(`0x${digits(hex)}`);
  else if (octal !== undefined) magnitude = BigInt(`0o${digits(octal) || '0'}`);
  else magnitude = BigInt(digits(decimal!));
  return String(sign === '-' ? -magnitude : magnitude);
}

function plainScalarJson(text: string): string | undefined {
  if (NULL_TEXT.test(text)) return 'null';
  if (TRUE_TEXT.test(text)) return 'true';
  if (FALSE_TEXT.test(text)) return 'false';
  const integer = integerJson(text);
  if (integer !== undefined) return integer;
  if (FLOAT_TEXT.test(text)) {
    const value = Number(text.replaceAll('_', ''));
    if (!Number.isFinite(value)) return JSON.stringify(String(value));
    const json = JSON.stringify(value);
    return Number.isInteger(value) && !json.includes('e') ? `${json}.0` : json;
  }
  return NON_FINITE_TEXT.test(text) ? undefined : JSON.stringify(text);
}

/**
 * The JSON text CloudFormation derives from a YAML state machine definition. Its reader is not a
 * stock YAML 1.1 schema: dates and `12:30:45` stay text, and an alias becomes its own name.
 */
export function yamlDefinitionToJson(text: string): ConvertedDefinition {
  const body = text.replace(/^\uFEFF/, '');
  const lineCounter = new LineCounter();
  const documents = parseAllDocuments(body, {
    version: '1.1',
    schema: 'failsafe',
    uniqueKeys: false,
    logLevel: 'silent',
    lineCounter,
  });
  const lineOf = (offset: number): number => lineCounter.linePos(offset).line;
  const refuse = (offset: number, why: string): never => {
    throw new DefinitionYamlError(`line ${lineOf(offset)}: ${why}`);
  };
  const document = Array.isArray(documents) ? documents[0] : undefined;
  if (document === undefined) throw new DefinitionYamlError('it holds no document');
  const syntaxError = document.errors[0];
  if (syntaxError !== undefined) {
    const remedy =
      syntaxError.code === 'BAD_INDENT'
        ? '; inside a multi-line [ ] or { }, indent every line further than the key that opens it'
        : '';
    refuse(syntaxError.pos[0], `${syntaxError.code}${remedy}`);
  }
  if (!isMap(document.contents)) {
    throw new DefinitionYamlError('its top level is not a mapping');
  }

  const aliasLines: number[] = [];
  const offsetOf = (node: Node): number => node.range?.[0] ?? 0;
  const textOf = (node: Scalar): string => node.source ?? '';

  const swallowedLines: number[] = [];
  const sourceOf = (node: Node): string => body.slice(node.range?.[0], node.range?.[1]);
  const swallowed = document.contents.flow === true ? NOT_IN_JSON : SWALLOWED_TEXT;
  const notePlainInFlow = (node: Scalar): void => {
    if (node.type === Scalar.PLAIN && swallowed.test(sourceOf(node))) {
      swallowedLines.push(lineOf(offsetOf(node)));
    }
  };

  const toJson = (node: unknown, inFlow: boolean): string => {
    if (node === null || node === undefined) return 'null';
    if (isAlias(node)) {
      aliasLines.push(lineOf(offsetOf(node)));
      return JSON.stringify(node.source);
    }
    if (isSeq(node)) {
      const isFlow = inFlow || node.flow === true;
      return `[${node.items.map((item) => toJson(item, isFlow)).join(',')}]`;
    }
    if (isMap(node)) {
      const isFlow = inFlow || node.flow === true;
      const members = new Map<string, string>();
      for (const { key, value } of node.items) {
        if (key !== null && !isScalar(key)) {
          refuse(offsetOf(node), 'a mapping key is not plain text');
        }
        if (isScalar(key) && isFlow) {
          if (key.type === Scalar.PLAIN && value !== null && /[\r\n]/.test(sourceOf(key))) {
            refuse(offsetOf(key), 'a key spans lines: a comment, or a missing comma');
          }
          notePlainInFlow(key);
        }
        const name = JSON.stringify(key === null ? '' : textOf(key as Scalar));
        members.set(name, toJson(value, isFlow));
      }
      return `{${[...members].map(([name, value]) => `${name}:${value}`).join(',')}}`;
    }
    const scalar = node as Scalar;
    if (inFlow) notePlainInFlow(scalar);
    const text = textOf(scalar);
    const typed =
      scalar.tag === undefined ? scalar.type === Scalar.PLAIN : TYPED_TAG.test(scalar.tag);
    if (!typed) return JSON.stringify(text);
    const json = plainScalarJson(text) ?? refuse(offsetOf(scalar), 'JSON has no such number');
    return scalar.tag === FLOAT_TAG && /^-?\d+$/.test(json) ? `${json}.0` : json;
  };

  return { json: toJson(document.contents, false), aliasLines, swallowedLines };
}

/** Whether masking finds a secret `text` in a number that YAML read from it. */
function isMaskableNumber(value: unknown, text: string): boolean {
  return typeof value === 'number' && /^[-+.eE\d]+$/.test(text) && !/^[-+]?0\d/.test(text);
}

/** Whether `value` is the JSON document `text` holds; redaction masks a definition with one whole. */
function isDocument(value: unknown, text: string): boolean {
  if (value === null || typeof value !== 'object') return false;
  try {
    return isDeepStrictEqual(value, JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * The first substitution named in `secrets` whose value `render` does not carry over as it is.
 * State is redacted by searching for the value itself, so a rewritten one would stay readable.
 */
export function rewrittenSecret(
  render: (substitutions: Readonly<Record<string, unknown>>) => string,
  substitutions: Readonly<Record<string, unknown>>,
  secrets: readonly string[]
): string | undefined {
  return secrets.find((name) => {
    const text = String(substitutions[name]);
    let marker = 'cdkdSecretPlace';
    const restored = (value: string): string => value.replaceAll(marker, () => text);
    const same = (placed: unknown, sent: unknown): boolean => {
      if (typeof placed === 'string') {
        return (
          restored(placed) === sent ||
          (placed === marker &&
            (String(sent) === text || isMaskableNumber(sent, text) || isDocument(sent, text)))
        );
      }
      if (Array.isArray(placed)) {
        return (
          Array.isArray(sent) &&
          placed.length === sent.length &&
          placed.every((item, i) => same(item, sent[i]))
        );
      }
      if (placed === null || typeof placed !== 'object') return placed === sent;
      if (sent === null || typeof sent !== 'object' || Array.isArray(sent)) return false;
      const members = Object.entries(placed);
      return (
        members.length === Object.keys(sent).length &&
        members.every(
          ([key, value]) =>
            Object.hasOwn(sent, restored(key)) &&
            same(value, (sent as Record<string, unknown>)[restored(key)])
        )
      );
    };
    try {
      const sent = render(substitutions);
      while (sent.includes(marker)) marker += 'X';
      return !same(JSON.parse(render({ ...substitutions, [name]: marker })), JSON.parse(sent));
    } catch {
      return true;
    }
  });
}
