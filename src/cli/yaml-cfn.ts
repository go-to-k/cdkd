import {
  Document,
  Pair,
  Scalar,
  YAMLError,
  YAMLMap,
  YAMLSeq,
  parseDocument as yamlParseDocument,
  stringify as yamlStringify,
} from 'yaml';
import type { CollectionTag, ScalarTag } from 'yaml';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';
import { getLogger } from '../utils/logger.js';

export type CfnTemplate = Record<string, unknown>;
export type TemplateFormat = 'json' | 'yaml';

const FN_TAGS = [
  'GetAtt',
  'Sub',
  'Join',
  'Select',
  'Split',
  'If',
  'Equals',
  'And',
  'Or',
  'Not',
  'FindInMap',
  'Base64',
  'Cidr',
  'GetAZs',
  'ImportValue',
  'Length',
  'ToJsonString',
  'ForEach',
] as const;

interface YamlNodeLike {
  toJSON(): unknown;
}

function nodeJs(node: unknown): unknown {
  if (node === null || node === undefined) return null;
  if (typeof node === 'object' && node !== null && 'toJSON' in node) {
    return (node as YamlNodeLike).toJSON();
  }
  return node;
}

/** `identify: () => false`: the library must never auto-tag on stringify. */
function buildCustomTags(): Array<ScalarTag | CollectionTag> {
  const tags: Array<ScalarTag | CollectionTag> = [];

  tags.push({
    tag: '!Ref',
    resolve(value: string): unknown {
      return { Ref: value };
    },
    identify: () => false,
  } as ScalarTag);

  tags.push({
    tag: '!Condition',
    resolve(value: string): unknown {
      return { Condition: value };
    },
    identify: () => false,
  } as ScalarTag);

  tags.push({
    tag: '!Transform',
    collection: 'map',
    resolve(node: YAMLMap): unknown {
      return { 'Fn::Transform': nodeJs(node) };
    },
    identify: () => false,
  } as CollectionTag);

  tags.push({
    tag: '!GetAtt',
    resolve(value: string): unknown {
      const dot = value.indexOf('.');
      if (dot < 0) {
        throw new Error(`${GETATT_SHAPE_REFUSAL}; got '${value}'`);
      }
      return { 'Fn::GetAtt': [value.slice(0, dot), value.slice(dot + 1)] };
    },
    identify: () => false,
  } as ScalarTag);
  tags.push({
    tag: '!GetAtt',
    collection: 'seq',
    resolve(node: YAMLSeq): unknown {
      return { 'Fn::GetAtt': nodeJs(node) };
    },
    identify: () => false,
  } as CollectionTag);

  for (const name of FN_TAGS) {
    if (name === 'GetAtt') continue;
    const longKey = `Fn::${name}`;
    tags.push({
      tag: `!${name}`,
      resolve(value: string | number | null): unknown {
        return { [longKey]: value };
      },
      identify: () => false,
    } as ScalarTag);
    tags.push({
      tag: `!${name}`,
      collection: 'seq',
      resolve(node: YAMLSeq): unknown {
        return { [longKey]: nodeJs(node) };
      },
      identify: () => false,
    } as CollectionTag);
    tags.push({
      tag: `!${name}`,
      collection: 'map',
      resolve(node: YAMLMap): unknown {
        return { [longKey]: nodeJs(node) };
      },
      identify: () => false,
    } as CollectionTag);
  }

  return tags;
}

const CUSTOM_TAGS = buildCustomTags();

const GETATT_SHAPE_REFUSAL = "!GetAtt requires '<LogicalId>.<Attribute>'";

const YAML_ALIAS_EXHAUSTION = 'Excessive alias count indicates a resource exhaustion attack';

/**
 * YAML error messages quote template source, which may hold secrets: render only the code and
 * position.
 */
function describeYamlFinding(err: unknown): string {
  if (err instanceof YAMLError) {
    const at = err.linePos?.[0];
    const where = at ? ` at line ${at.line}, column ${at.col}` : '';
    if (err.code === 'TAG_RESOLVE_FAILED' && err.message.startsWith(GETATT_SHAPE_REFUSAL)) {
      return `${GETATT_SHAPE_REFUSAL}${where}`;
    }
    return `${err.name} ${err.code}${where}`;
  }
  if (err instanceof Error) {
    return err.message === YAML_ALIAS_EXHAUSTION
      ? `${err.name}: ${YAML_ALIAS_EXHAUSTION}`
      : err.name || 'Error';
  }
  return describeAwsFailure(err).detail;
}

/** Not `yaml.parse`: it prints warnings to stderr with a code frame of the template. */
function parseYamlTemplate(body: string): unknown {
  const doc = yamlParseDocument(body, { customTags: CUSTOM_TAGS });
  const logger = getLogger();
  for (const warning of doc.warnings) {
    logger.debug(safeMsg`Template YAML warning: ${parseFailureDebugDetail(warning)}`);
    logger.warn(safeMsg`Template YAML warning: ${describeYamlFinding(warning)}`);
  }
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc.toJS();
}

export function parseCfnTemplate(text: string): CfnTemplate {
  const format = detectTemplateFormat(text);
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  if (format === 'json') {
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      // V8's SyntaxError quotes template text, which may hold plaintext secrets: send it to
      // `debug` only.
      getLogger().debug(safeMsg`Template failed to parse as JSON: ${parseFailureDebugDetail(err)}`);
      throw new Error(
        `Template is not valid JSON. Cause: ${describeJsonParseFailure(err, utf8ByteLength(body))}`
      );
    }
  } else {
    try {
      parsed = parseYamlTemplate(body);
    } catch (err) {
      getLogger().debug(safeMsg`Template failed to parse as YAML: ${parseFailureDebugDetail(err)}`);
      throw new Error(`Template is not valid YAML. Cause: ${describeYamlFinding(err)}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Template root is not an object.`);
  }
  return parsed as CfnTemplate;
}

export function stringifyCfnTemplate(template: CfnTemplate, format: TemplateFormat): string {
  if (format === 'json') {
    return JSON.stringify(template, null, 2);
  }
  const doc = new Document();
  doc.contents = jsToYamlNode(template, doc) as YAMLMap;
  // CloudFormation does not understand YAML anchors; `lineWidth: 0` keeps ARNs and Sub templates
  // on one line.
  return yamlStringify(doc, {
    aliasDuplicateObjects: false,
    lineWidth: 0,
  });
}

function jsToYamlNode(value: unknown, doc: Document): unknown {
  if (value === null || value === undefined) {
    return new Scalar(null);
  }
  if (typeof value !== 'object') {
    return doc.createNode(value);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) {
      seq.items.push(jsToYamlNode(item, doc));
    }
    return seq;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length === 1) {
    const k = keys[0]!;
    const v = (value as Record<string, unknown>)[k];
    const tag = intrinsicShorthandFor(k);
    if (tag) {
      return makeIntrinsicNode(tag, v, doc);
    }
  }
  const map = new YAMLMap();
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    map.items.push(new Pair(doc.createNode(k), jsToYamlNode(v, doc)));
  }
  return map;
}

function intrinsicShorthandFor(key: string): string | null {
  if (key === 'Ref') return '!Ref';
  if (key === 'Condition') return '!Condition';
  if (!key.startsWith('Fn::')) return null;
  const name = key.slice('Fn::'.length);
  if (name === 'Transform') return '!Transform';
  if (name === 'GetAtt') return '!GetAtt';
  if ((FN_TAGS as readonly string[]).includes(name)) return `!${name}`;
  return null;
}

function makeIntrinsicNode(tag: string, value: unknown, doc: Document): unknown {
  if (tag === '!Ref' || tag === '!Condition') {
    const s = new Scalar(typeof value === 'string' ? value : String(value));
    s.tag = tag;
    return s;
  }
  if (tag === '!GetAtt') {
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string'
    ) {
      const s = new Scalar(`${value[0]}.${value[1]}`);
      s.tag = tag;
      return s;
    }
    const node = jsToYamlNode(value, doc) as YAMLSeq;
    node.tag = tag;
    return node;
  }
  const node = jsToYamlNode(value, doc) as { tag?: string };
  node.tag = tag;
  return node;
}

export function detectTemplateFormat(text: string): TemplateFormat {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const trimmed = stripped.trimStart();
  if (trimmed.length === 0) return 'json';
  const first = trimmed.charCodeAt(0);
  if (first === 0x7b || first === 0x5b) return 'json';
  return 'yaml';
}

export function parseCfnTemplateWithFormat(text: string): {
  template: CfnTemplate;
  format: TemplateFormat;
} {
  const format = detectTemplateFormat(text);
  const template = parseCfnTemplate(text);
  return { template, format };
}

export function detectTemplateFormatByPath(path: string): TemplateFormat | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  return null;
}
